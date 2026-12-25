import { afterEach, describe, expect, it, vi } from 'vitest'
import { unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions as PromptOptions } from '../../../src/host/common/llm-compat.ts'
import {
  COMPOSIO_IMAGE_INPUT_ESTIMATE_TOKENS,
  COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS,
  COMPOSIO_MIN_CONTEXT_WINDOW,
  COMPOSIO_MODEL_ID,
} from '../../../src/shared/composio-contracts.ts'
import { ComposioAdapter } from '../../../src/host/providers/composio/adapter.ts'
import { ComposioConversationStore } from '../../../src/host/providers/composio/conversation-store.ts'
import { buildComposioRpcSource, runComposioSandbox, testComposioConnection } from '../../../src/host/providers/composio/client.ts'
import { COMPOSIO_MAX_MESSAGE_BYTES, COMPOSIO_MESSAGE_BUDGET_BYTES, composioArenaMessageBytes } from '../../../src/host/providers/composio/arena-message.ts'
import { assertComposioInputBudget, buildComposioPrompt, buildComposioPromptPayload, canonicalComposioTools, estimateInputTokens, parseComposioLocalToolCalls, resolveOutputReservation } from '../../../src/host/providers/composio/mapper.ts'
import { COMPOSIO_MODEL_CATALOG, catalogModelOptions, effectiveContextWindow, resolveComposioModel } from '../../../src/host/providers/composio/model-catalog.ts'
import { getComposioWebStatus, parseComposioSettingsPatch } from '../../../src/host/providers/composio/routes.ts'
import { ComposioCredentialStore, ComposioSettingsStore, defaultComposioSettings, parseComposioSettings } from '../../../src/host/providers/composio/token-store.ts'

const SENTINEL = 'DSH_COMPOSIO_RESULT_7f3c2a:'
const completion = {
  choices: [{ message: { role: 'assistant', content: 'Hello from sandbox' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 } },
}
function okEnvelope(raw: unknown, extra: Record<string, unknown> = {}) {
  return { data: { result_type: 'completed', data: { stdout: SENTINEL + JSON.stringify(raw) + '\n' }, error: null, log_id: 'log-1', ...extra } }
}
function fakeFetch(response: (url: string, init: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => response(String(input), init ?? {}))
}
function successFetch(raw: unknown = completion) {
  return fakeFetch((url, init) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.endsWith('/tool_router/session')) return Response.json({ session_id: 'sess/1' }, { status: 201 })
    if (url.endsWith('/execute_meta')) return Response.json(okEnvelope(raw))
    throw new Error('unexpected ' + url)
  })
}
function rawFetch(raw: unknown) {
  return fakeFetch((url, init) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
    return Response.json(okEnvelope(raw))
  })
}
const tempFiles: string[] = []
afterEach(async () => { for (const path of tempFiles.splice(0)) { try { await unlink(path) } catch { /* specific temp file already absent */ } } })

describe('Composio transport', () => {
  it('builds the current sandbox invoke_llm RPC with an encoded prompt and raw JSON output', () => {
    const prompt = "quote \" and ' and backtick ` and\\nnewline 中文"
    const source = buildComposioRpcSource(prompt)
    expect(source).toContain('/api/v3.1/tool_router/internal/invoke_llm')
    expect(source).toContain('requests.post')
    expect(source).not.toContain('COMPOSIO_SEARCH_GROQ_CHAT')
    expect(source).not.toContain('run_composio_tool')
    expect(source).not.toContain(prompt)
    expect(source).not.toContain('"max_tokens"')
    expect(source).not.toContain('"tools"')
    const encoded = /_dsh_prompt = base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(source)?.[1]
    expect(encoded).toBeDefined()
    expect(Buffer.from(encoded!, 'base64').toString('utf8')).toBe(prompt)
  })

  it('creates one session, maps disjoint cached usage, and best-effort deletes', async () => {
    const fetchFn = successFetch()
    const result = await runComposioSandbox(fetchFn as unknown as typeof fetch, 'secret-key', 'Hello')
    expect(result.text).toBe('Hello from sandbox')
    expect(result.finishReason).toBe('stop')
    expect(result).not.toHaveProperty('toolCalls')
    expect(result.logId).toBe('log-1')
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 4, totalTokens: 16, cacheReadTokens: 3, reasoningTokens: 1 })
    const calls = fetchFn.mock.calls as unknown as [string, RequestInit][]
    expect(calls.map(call => [call[0], call[1].method])).toEqual([
      ['https://backend.composio.dev/api/v3.1/tool_router/session', 'POST'],
      ['https://backend.composio.dev/api/v3.1/tool_router/session/sess%2F1/execute_meta', 'POST'],
      ['https://backend.composio.dev/api/v3.1/tool_router/session/sess%2F1', 'DELETE'],
    ])
    expect(calls[0]![1].headers).toMatchObject({ 'x-api-key': 'secret-key', 'content-type': 'application/json' })
    expect(JSON.parse(String(calls[0]![1].body))).toEqual({ user_id: 'dsh-composio-experimental', workbench: { enable: true } })
    const execute = JSON.parse(String(calls[1]![1].body))
    expect(execute.slug).toBe('COMPOSIO_REMOTE_WORKBENCH')
    expect(execute.arguments.code_to_execute).toContain('/api/v3.1/tool_router/internal/invoke_llm')
  })

  it('keeps an embedded sentinel inside assistant text as text, not as the outer envelope', async () => {
    const tricky = 'prefix DSH_COMPOSIO_RESULT_7f3c2a:{"fake":1} inline\nDSH_COMPOSIO_RESULT_7f3c2a:{"lineStartFake":true} suffix'
    const result = await runComposioSandbox(rawFetch({ choices: [{ message: { content: tricky }, finish_reason: 'stop' }] }), 'k', 'hello')
    expect(result.text).toBe(tricky)
    expect(result.finishReason).toBe('stop')
  })

  it('normalizes the current session-bound invoke_llm RPC envelope including model and usage', async () => {
    const raw = { content: 'OK', model: 'openai/gpt-6-luna', finish_reason: 'stop', usage: { input_tokens: 77, output_tokens: 5, cost_usd: 0.0000102 } }
    const result = await runComposioSandbox(rawFetch(raw), 'k', 'hello')
    expect(result).toMatchObject({ text: 'OK', finishReason: 'stop', usage: { inputTokens: 77, outputTokens: 5, totalTokens: 82 } })
  })

  it('accepts warnings before the single outer sentinel line', async () => {
    const fetchFn = fakeFetch((url, init) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
      return Response.json({ data: { result_type: 'completed', data: { stdout: 'sandbox note\n' + SENTINEL + JSON.stringify(completion) + '\n' } } })
    })
    await expect(runComposioSandbox(fetchFn, 'k', 'hello')).resolves.toMatchObject({ text: 'Hello from sandbox' })
  })

  it.each([
    ['nonempty tool_calls with text', { choices: [{ message: { content: 'text plus call', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } }] }, finish_reason: 'stop' }] }],
    ['nonempty tool_calls with tool finish', { choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }],
    ['legacy function_call', { choices: [{ message: { content: '', function_call: { name: 'lookup', arguments: '{}' } }, finish_reason: 'stop' }] }],
    ['finish_reason tool_calls without calls', { choices: [{ message: { content: 'partial' }, finish_reason: 'tool_calls' }] }],
    ['finish_reason function_call', { choices: [{ message: { content: 'partial' }, finish_reason: 'function_call' }] }],
    ['object-shaped malformed tool_calls', { choices: [{ message: { content: 'hi', tool_calls: { id: 'c1', function: { name: 'lookup', arguments: '{}' } } }, finish_reason: 'stop' }] }],
    ['string-shaped malformed tool_calls', { choices: [{ message: { content: 'hi', tool_calls: 'lookup' }, finish_reason: 'stop' }] }],
  ])('rejects upstream %s clearly without executing or mapping tools', async (_name, raw) => {
    const fetchFn = rawFetch(raw)
    const error = await runComposioSandbox(fetchFn, 'k', 'hello').catch(cause => cause)
    expect(error).toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(String(error)).toMatch(/tool|function_call/)
    expect((fetchFn.mock.calls as unknown as [string, RequestInit][]).some(call => call[1].method === 'DELETE')).toBe(true)
  })

  it('accepts explicit null or an empty tool_calls array as a plain text response', async () => {
    for (const toolCalls of [null, []]) {
      const raw = { choices: [{ message: { content: 'plain', tool_calls: toolCalls }, finish_reason: 'stop' }] }
      await expect(runComposioSandbox(rawFetch(raw), 'k', 'hello')).resolves.toMatchObject({ text: 'plain' })
    }
  })

  it('maps length to max-tokens and accepts the successful marker shape', async () => {
    const fetchFn = fakeFetch((url, init) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
      return Response.json({ successful: true, data: { stdout: SENTINEL + JSON.stringify({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] }) } })
    })
    const result = await runComposioSandbox(fetchFn, 'k', 'hello')
    expect(result.finishReason).toBe('max-tokens')
    expect(result.text).toBe('partial')
  })

  it.each([
    ['empty stdout', { data: { result_type: 'completed', data: { stdout: '  \n' } } }],
    ['missing sentinel', { data: { result_type: 'completed', data: { stdout: 'plain answer' } } }],
    ['two outer sentinel lines', { data: { result_type: 'completed', data: { stdout: SENTINEL + JSON.stringify(completion) + '\n' + SENTINEL + JSON.stringify(completion) + '\n' } } }],
    ['malformed sentinel JSON', { data: { result_type: 'completed', data: { stdout: SENTINEL + '{not-json}\n' } } }],
    ['failed status', { data: { result_type: 'failed', error: 'tool failed', data: { stdout: SENTINEL + '{}' } } }],
    ['blocked status', { data: { result_type: 'blocked', error: 'blocked by policy' } }],
    ['missing choices', { data: { result_type: 'completed', data: { stdout: SENTINEL + '{}' } } }],
    ['unsupported finish reason', { data: { result_type: 'completed', data: { stdout: SENTINEL + JSON.stringify({ choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }] }) } } }],
  ])('rejects %s with PROVIDER_ERROR and still deletes the session', async (_name, body) => {
    const fetchFn = fakeFetch((url, init) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
      return Response.json(body)
    })
    await expect(runComposioSandbox(fetchFn as unknown as typeof fetch, 'k', 'hello')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect((fetchFn.mock.calls as unknown as [string, RequestInit][]).some(call => call[1].method === 'DELETE')).toBe(true)
  })

  it('classifies auth errors, transports an abort, and redacts transport error messages', async () => {
    const denied = fakeFetch(() => new Response('bad key secret-key', { status: 401 }))
    const error = await runComposioSandbox(denied, 'secret-key', 'hello').catch(cause => cause)
    expect(error).toMatchObject({ code: 'INVALID_CREDENTIAL' })
    expect(String(error)).toContain('(401)')
    expect(String(error)).not.toContain('secret-key')
    for (const padding of [595, 498]) {
      const boundaryDetail = fakeFetch(() => new Response('x'.repeat(padding) + 'secret-key', { status: 401 }))
      const boundary = await runComposioSandbox(boundaryDetail, 'secret-key', 'hello').catch(cause => cause)
      expect(boundary.message).toContain('[RED')
      expect(boundary.message).not.toContain('secre')
    }
    const failedWithLog = fakeFetch((url, init) => {
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
      return Response.json({ result_type: 'failed', log_id: 'secret-key', error: 'z'.repeat(498) + 'secret-key' })
    })
    const redactedFailure = await runComposioSandbox(failedWithLog, 'secret-key', 'hello').catch(cause => cause)
    expect(redactedFailure.message).toContain('[REDACTED]')
    expect(redactedFailure.message).not.toContain('secre')
    const controller = new AbortController(); controller.abort()
    await expect(runComposioSandbox(successFetch(), 'k', 'hello', controller.signal)).rejects.toMatchObject({ code: 'ABORTED' })
    const broken = fakeFetch(() => { throw new Error('connect failed for secret-key on socket') })
    const transport = await runComposioSandbox(broken, 'secret-key', 'hello').catch(cause => cause)
    expect(transport).toMatchObject({ code: 'TRANSPORT' })
    expect(transport.message).toContain('[REDACTED]')
    expect(transport.message).not.toContain('secret-key')
    expect((transport as { cause?: Error }).cause?.message).not.toContain('secret-key')
  })

  it('ignores a failed DELETE and reports connection failures without a key', async () => {
    const fetchFn = fakeFetch((url, init) => {
      if (init.method === 'DELETE') throw new Error('cleanup unavailable')
      if (url.endsWith('/session')) return Response.json({ session_id: 's' }, { status: 201 })
      return Response.json(okEnvelope(completion))
    })
    await expect(runComposioSandbox(fetchFn, 'k', 'hello')).resolves.toMatchObject({ text: 'Hello from sandbox' })
    await expect(testComposioConnection({ read: async () => null }, fetchFn)).resolves.toMatchObject({ connected: false })
  })
})

describe('Composio usage normalization', () => {
  it('subtracts cached reads from inputTokens and keeps totalTokens as aggregate prompt plus output', async () => {
    const result = await runComposioSandbox(successFetch(), 'k', 'hello')
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 4, totalTokens: 16, cacheReadTokens: 3, reasoningTokens: 1 })
  })
  it('derives an absent total from prompt plus output and omits an inconsistent provider total', async () => {
    const derived = await runComposioSandbox(rawFetch({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } }), 'k', 'hello')
    expect(derived.usage).toEqual({ inputTokens: 9, outputTokens: 4, totalTokens: 16, cacheReadTokens: 3 })
    const inconsistent = await runComposioSandbox(rawFetch({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 99, prompt_tokens_details: { cached_tokens: 3 } } }), 'k', 'hello')
    expect(inconsistent.usage).toEqual({ inputTokens: 9, outputTokens: 4, cacheReadTokens: 3 })
    expect(inconsistent.usage).not.toHaveProperty('totalTokens')
  })
  it('omits inconsistent cached usage and invalid prompt usage entirely', async () => {
    const overCached = await runComposioSandbox(rawFetch({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6, prompt_tokens_details: { cached_tokens: 5 } } }), 'k', 'hello')
    expect(overCached.usage).toBeUndefined()
    const invalid = await runComposioSandbox(rawFetch({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: -1, completion_tokens: 4 } }), 'k', 'hello')
    expect(invalid.usage).toBeUndefined()
  })
  it.each([-1, 16.5, '16', null, true])('omits a present malformed provider total (%s) instead of deriving one', async (total_tokens) => {
    const raw = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens, prompt_tokens_details: { cached_tokens: 3 } } }
    const result = await runComposioSandbox(rawFetch(raw), 'k', 'hello')
    expect(result.usage).toEqual({ inputTokens: 9, outputTokens: 4, cacheReadTokens: 3 })
    expect(result.usage).not.toHaveProperty('totalTokens')
  })
})

describe('Composio normalization, budgets, and identity', () => {
  it('flattens system and messages deterministically with role markers', () => {
    const prompt = buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, system: 'Rules', messages: [{ role: 'user', content: [{ type: 'text', text: 'Question' }] }, { role: 'assistant', content: 'Answer' }] } as unknown as PromptOptions)
    expect(prompt).toBe('[system]\nRules\n\n[user]\nQuestion\n\n[assistant]\nAnswer')
  })
  it('rejects misplaced tool calls and unreadable images on every route', () => {
    expect(() => buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [{ type: 'tool-call', id: 'x', name: 'x', arguments: '{}' }] }] } as unknown as PromptOptions)).toThrow(/only text, images, and local tool history/)
    expect(() => buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [{ type: 'image', text: 'x' }] }] } as unknown as PromptOptions)).toThrow(/image input is unavailable/)
  })
  it('omits prior reasoning and marks file blocks while preserving text and local tool history', () => {
    const prompt = buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, tools: [{ name: 'local_echo', description: 'Echo', parameters: { type: 'object' } }], messages: [
      { role: 'user', content: [{ type: 'text', text: 'Inspect ' }, { type: 'file' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'PRIVATE_CHAIN_OF_THOUGHT' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'Let me check locally.' }, { type: 'text', text: 'Checking.' }, { type: 'tool-call', id: 'c1', name: 'local_echo', arguments: '{"text":"hi"}' }] },
      { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'reasoning', text: 'nested private thought' }, { type: 'text', text: 'RESULT_OK' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'FINAL_PRIVATE_THOUGHT' }, { type: 'text', text: 'Conclusion' }] },
    ] } as unknown as PromptOptions)
    for (const hidden of ['PRIVATE_CHAIN_OF_THOUGHT', 'Let me check locally.', 'nested private thought', 'FINAL_PRIVATE_THOUGHT']) {
      expect(prompt).not.toContain(hidden)
    }
    expect(prompt).toContain('[user]\nInspect [file]')
    expect(prompt).toContain('[assistant]\nChecking.<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"hi"}}</dsh_local_tool_call>')
    expect(prompt).toContain('[local tool result id="c1" error="false"]\nRESULT_OK')
    expect(prompt).toContain('[assistant]\nConclusion')
    expect(prompt.split('\n\n').some(section => section === '[assistant]')).toBe(false)
  })
  it('projects resolved attachments into ordered image files without putting base64 into prompt text', () => {
    const resolved = new Map([['img-1', { kind: 'inline' as const, mediaType: 'IMAGE/PNG', data: 'AQID' }], ['img-2', { kind: 'inline' as const, mediaType: 'image/jpeg', data: 'BAUG' }]])
    const first = { role: 'user', content: [{ type: 'text', text: 'Look ' }, { type: 'image', attachment: { attachmentId: 'img-1' } }, { type: 'text', text: ' please' }] }
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [first] } as unknown as PromptOptions, { images: resolved, acceptsImages: true })
    expect(payload.text).toBe('[user]\nLook [image 1 attached below] please')
    expect(payload.images).toEqual([{ mediaType: 'image/png', data: 'AQID', filename: 'image-1.png' }])
    expect(payload.text).not.toContain('AQID')
    const next = { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img-2' } }] }
    const continued = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [first, { role: 'assistant', content: [{ type: 'text', text: 'seen' }] }, next] } as unknown as PromptOptions, { from: 2, images: resolved, acceptsImages: true })
    expect(continued.text).toBe('[user]\n[image 2 attached below]')
    expect(continued.images).toEqual([{ mediaType: 'image/jpeg', data: 'BAUG', filename: 'image-2.jpg' }])
    const toolImage = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'tool', toolCallId: 'shot', content: [{ type: 'text', text: 'captured ' }, { type: 'image', attachment: { attachmentId: 'img-1' } }] }] } as unknown as PromptOptions, { images: resolved, acceptsImages: true })
    expect(toolImage.text).toContain('[local tool result id="shot" error="false"]\ncaptured [image 1 attached below]')
    expect(toolImage.images).toHaveLength(1)
  })
  it('fails clearly for unavailable, unsupported, or malformed image input', () => {
    const message = (block: unknown) => ({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [block] }] } as unknown as PromptOptions)
    expect(() => buildComposioPromptPayload(message({ type: 'image', attachment: { attachmentId: 'missing' } }), { acceptsImages: true })).toThrow(/unavailable/)
    expect(() => buildComposioPromptPayload(message({ type: 'image', mimeType: 'image/svg+xml', data: 'AQID' }), { acceptsImages: true })).toThrow(/PNG, JPEG, GIF, or WebP/)
    expect(() => buildComposioPromptPayload(message({ type: 'image', mimeType: 'image/png', data: 'not base64!' }), { acceptsImages: true })).toThrow(/valid base64/)
  })
  it('parses only declared local tool tags and round-trips tool history', () => {
    const tools = [{ name: 'local_echo', description: 'Echo local text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]
    const prompt = buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, tools, messages: [
      { role: 'user', content: [{ type: 'text', text: 'echo it' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'old_call', name: 'local_echo', arguments: '{"text":"hi"}' }] },
      { role: 'tool', toolCallId: 'old_call', isError: false, content: [{ type: 'text', text: 'LOCAL_RESULT' }] },
    ] } as unknown as PromptOptions)
    expect(prompt).toContain('[local_tool_protocol]')
    expect(prompt).toContain('"name":"local_echo"')
    expect(prompt).toContain('<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"hi"}}</dsh_local_tool_call>')
    expect(prompt).toContain('[local tool result id="old_call" error="false"]\nLOCAL_RESULT')
    const normalized = buildComposioPrompt({ provider: 'composio', model: COMPOSIO_MODEL_ID, tools, messages: [
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'norm_1', isError: true, content: [{ type: 'text', text: 'DENIED_LOCALLY' }] }] },
    ] } as unknown as PromptOptions)
    expect(normalized).toContain('[local tool result id="norm_1" error="true"]\nDENIED_LOCALLY')
    const parsed = parseComposioLocalToolCalls('Checking. <dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"PING"}}</dsh_local_tool_call>', new Set(['local_echo']))
    expect(parsed).toEqual({ text: 'Checking.', calls: [{ name: 'local_echo', arguments: '{"text":"PING"}' }] })
    expect(() => parseComposioLocalToolCalls('<dsh_local_tool_call>{"name":"shell","arguments":{}}</dsh_local_tool_call>', new Set(['local_echo']))).toThrow(/undeclared/)
    expect(() => parseComposioLocalToolCalls('<dsh_local_tool_call>not-json</dsh_local_tool_call>', new Set(['local_echo']))).toThrow(/malformed/)
  })
  it('uses 4,096 only as a local output reservation, not as a candidate upstream cap', () => {
    expect(COMPOSIO_LOCAL_OUTPUT_RESERVATION_TOKENS).toBe(4096)
    expect(resolveOutputReservation({})).toBe(4096)
    expect(resolveOutputReservation({ maxTokens: 512 })).toBe(4096)
    expect(resolveOutputReservation({ maxTokens: 8192 })).toBe(8192)
    expect(() => resolveOutputReservation({ maxTokens: 0 })).toThrow(/positive/)
  })
  it('estimates with a 10% margin and enforces the local budget boundary without silent truncation', () => {
    expect(estimateInputTokens('a')).toBe(2)
    expect(estimateInputTokens('a', 2)).toBe(2 + 2 * COMPOSIO_IMAGE_INPUT_ESTIMATE_TOKENS)
    expect(() => assertComposioInputBudget('a', 4_416, 4_096, undefined, 1)).toThrow(/estimated input does not fit/)
    expect(estimateInputTokens('a'.repeat(10))).toBe(11)
    expect(() => assertComposioInputBudget('x'.repeat(30_000), 32_000, 4096)).toThrow(/estimated input does not fit/)
    expect(() => assertComposioInputBudget('x'.repeat(25_134), 32_000, 4096)).not.toThrow()
    expect(() => assertComposioInputBudget('x'.repeat(25_135), 32_000, 4096)).toThrow(/estimated input does not fit/)
    expect(() => assertComposioInputBudget('ok', 32_000, 4096)).not.toThrow()
  })
  it('keeps a positive input allowance at the minimum context boundary and clamps persisted tiny overrides', () => {
    expect(COMPOSIO_MIN_CONTEXT_WINDOW).toBe(4416)
    const entry = COMPOSIO_MODEL_CATALOG[0]!
    expect(effectiveContextWindow(entry, { [COMPOSIO_MODEL_ID]: 2048 })).toBe(4416)
    expect(effectiveContextWindow(entry, { [COMPOSIO_MODEL_ID]: 4416 })).toBe(4416)
    expect(() => assertComposioInputBudget('ok', 4416, 4096)).not.toThrow()
    expect(() => assertComposioInputBudget('ok', 4415, 4096)).toThrow(/minimum 4416/)
    const sanitized = parseComposioSettings({ ...defaultComposioSettings(), contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 2048 } })
    expect(sanitized.contextWindowOverrides).toEqual({})
  })
  it('rejects too-small context overrides at the settings route boundary while accepting the minimum', () => {
    expect(() => parseComposioSettingsPatch({ contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 2048 } })).toThrow(/minimum 4416/)
    expect(parseComposioSettingsPatch({ contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 4416 } })).toEqual({ contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 4416 } })
    expect(parseComposioSettingsPatch({ contextWindowOverrides: { [COMPOSIO_MODEL_ID]: null } })).toEqual({ contextWindowOverrides: { [COMPOSIO_MODEL_ID]: null } })
  })
  it('budgets serialized UTF-8 bytes for CJK, emoji and JSON-escaped text instead of counting characters', () => {
    const one = (text: string) => buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [{ type: 'text', text }] }] } as unknown as PromptOptions)
    const dense = '你'.repeat(90_000)
    expect(dense.length).toBeLessThan(COMPOSIO_MAX_MESSAGE_BYTES)
    expect(Buffer.byteLength(dense, 'utf8')).toBeGreaterThan(COMPOSIO_MAX_MESSAGE_BYTES)
    const cjk = one(dense)
    expect(cjk).toMatchObject({ truncated: true, omittedImages: 0 })
    expect(cjk.text).toContain('[user]\n你')
    expect(cjk.text).toContain('Part of this message was omitted to fit the Composio 256 KB single-message limit')
    expect(composioArenaMessageBytes(cjk.text, cjk.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
    const emoji = '😀'.repeat(70_000)
    const astral = one(emoji)
    expect(astral.truncated).toBe(true)
    expect(Buffer.from(astral.text, 'utf8').toString('utf8')).toBe(astral.text)
    expect(astral.text).toContain('😀')
    expect(composioArenaMessageBytes(astral.text, astral.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
    const escaped = '"\n'.repeat(70_000)
    expect(Buffer.byteLength(escaped, 'utf8')).toBeLessThan(COMPOSIO_MAX_MESSAGE_BYTES)
    const json = one(escaped)
    expect(json.truncated).toBe(true)
    expect(json.text).toContain('Part of this message was omitted')
    expect(composioArenaMessageBytes(json.text, json.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('keeps the latest input and complete tool policy while excerpting oversized system context', () => {
    const system = 'BEGIN_SYSTEM_RULES\n' + 's'.repeat(280_000) + '\nEND_SYSTEM_OUTPUT_CONTRACT'
    const latest = 'LATEST_QUESTION_MUST_SURVIVE'
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, system, tools: [{ name: 'local_echo', description: 'Echo', parameters: { type: 'object' } }], messages: [{ role: 'user', content: [{ type: 'text', text: latest }] }] } as unknown as PromptOptions)
    expect(payload.truncated).toBe(true)
    expect(payload.text).toContain('[system]\nBEGIN_SYSTEM_RULES')
    expect(payload.text).toContain('END_SYSTEM_OUTPUT_CONTRACT')
    expect(payload.text).toContain('[System context was omitted')
    expect(payload.text).toContain('[local_tool_protocol]')
    expect(payload.text).toContain('"name":"local_echo"')
    expect(payload.text).toContain('[local_tool_reminder]')
    expect(payload.text).toContain('[user]\n' + latest)
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('omits oldest history first with a marker and leaves the newest evidence verbatim', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'ORIGINAL_TASK' }] },
      ...Array.from({ length: 40 }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `old-${String(index).padStart(2, '0')} ` + 'O'.repeat(8_000) }] })),
      { role: 'user', content: [{ type: 'text', text: 'LATEST_EVIDENCE' }] },
    ]
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages } as unknown as PromptOptions)
    expect(payload.truncated).toBe(true)
    expect(payload.omittedMessages).toBeGreaterThan(0)
    expect(payload.text).toContain('[Earlier conversation omitted to fit the Composio 256 KB single-message limit]')
    expect(payload.text).not.toContain('old-00 ')
    expect(payload.text).toContain('[user]\nLATEST_EVIDENCE')
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('marks inline images omitted with their oldest history and keeps the newest image', () => {
    const resolved = new Map([
      ['img-old', { kind: 'inline' as const, mediaType: 'IMAGE/PNG', data: 'A'.repeat(180_000) }],
      ['img-new', { kind: 'inline' as const, mediaType: 'image/jpeg', data: 'B'.repeat(180_000) }],
    ])
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [
      { role: 'user', content: [{ type: 'text', text: 'first ' }, { type: 'image', attachment: { attachmentId: 'img-old' } }] },
      { role: 'user', content: [{ type: 'text', text: 'second ' }, { type: 'image', attachment: { attachmentId: 'img-new' } }] },
    ] } as unknown as PromptOptions, { images: resolved, acceptsImages: true })
    expect(payload).toMatchObject({ truncated: true, omittedImages: 1 })
    expect(payload.images.map(image => image.filename)).toEqual(['image-2.jpg'])
    expect(payload.text).toContain('[image omitted to fit the Composio 256 KB single-message limit]')
    expect(payload.text).not.toContain('[image 1 attached below]')
    expect(payload.text).toContain('[image 2 attached below]')
    expect(payload.text).toContain('second [image 2 attached below]')
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
    const oversizedNewest = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'img-old' } }] }] } as unknown as PromptOptions, { images: new Map([['img-old', { kind: 'inline' as const, mediaType: 'image/png', data: 'C'.repeat(260_000) }]]), acceptsImages: true })
    expect(oversizedNewest).toMatchObject({ truncated: true, omittedImages: 1 })
    expect(oversizedNewest.images).toEqual([])
    expect(oversizedNewest.text).toContain('[image omitted to fit the Composio 256 KB single-message limit]')
    expect(composioArenaMessageBytes(oversizedNewest.text, oversizedNewest.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('keeps short and ordinary system prompts when only the newest message is oversized', () => {
    for (const system of ['SHORT_SYSTEM', 'SYSTEM_RULE '.repeat(20).trim()]) {
      const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, system, messages: [{ role: 'user', content: [{ type: 'text', text: 'BEGIN_LATEST\n' + '😀'.repeat(70_000) + '\nEND_LATEST' }] }] } as unknown as PromptOptions)
      expect(payload.truncated).toBe(true)
      expect(payload.omittedMessages).toBe(0)
      expect(payload.text).toContain('[system]\n' + system)
      expect(payload.text).toContain('BEGIN_LATEST')
      expect(payload.text).toContain('END_LATEST')
      expect(payload.text).toContain('Part of this message was omitted')
      expect(Buffer.from(payload.text, 'utf8').toString('utf8')).toBe(payload.text)
      expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
    }
  })
  it('drops long older history before touching a small screenshot attached to the newest message', () => {
    const resolved = new Map([['latest-shot', { kind: 'inline' as const, mediaType: 'IMAGE/PNG', data: 'A'.repeat(150_000) }]])
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'OLD_ANCHOR' }] },
      ...Array.from({ length: 10 }, (_, index) => ({ role: 'user', content: [{ type: 'text', text: `old-block-${index} ` + 'O'.repeat(40_000) }] })),
      { role: 'user', content: [{ type: 'text', text: 'LOOK_AT_THE_SCREENSHOT ' }, { type: 'image', attachment: { attachmentId: 'latest-shot' } }] },
    ]
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages } as unknown as PromptOptions, { images: resolved, acceptsImages: true })
    expect(payload.truncated).toBe(true)
    expect(payload.omittedMessages).toBeGreaterThan(0)
    expect(payload.omittedImages).toBe(0)
    expect(payload.images.map(image => image.filename)).toEqual(['image-1.png'])
    expect(payload.text).toContain('LOOK_AT_THE_SCREENSHOT [image 1 attached below]')
    expect(payload.text).toContain('[Earlier conversation omitted to fit the Composio 256 KB single-message limit]')
    expect(payload.text).not.toContain('OLD_ANCHOR')
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('keeps a fitting latest image and excerpts the oversized text beside it', () => {
    const resolved = new Map([['latest-shot', { kind: 'inline' as const, mediaType: 'IMAGE/PNG', data: 'B'.repeat(150_000) }]])
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, messages: [{ role: 'user', content: [{ type: 'text', text: 'SCREEN_HEAD\n' + 'T'.repeat(150_000) + '\nSCREEN_TAIL' }, { type: 'image', attachment: { attachmentId: 'latest-shot' } }] }] } as unknown as PromptOptions, { images: resolved, acceptsImages: true })
    expect(payload.truncated).toBe(true)
    expect(payload.omittedImages).toBe(0)
    expect(payload.images).toHaveLength(1)
    expect(payload.text).toContain('SCREEN_HEAD')
    expect(payload.text).toContain('SCREEN_TAIL')
    expect(payload.text).toContain('Part of this message was omitted')
    expect(payload.text).toContain('[image 1 attached below]')
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('preserves both ends when system context and the newest message are both oversized', () => {
    const system = 'BEGIN_RULES\n' + 's'.repeat(280_000) + '\nEND_RULES'
    const latest = 'LATEST_BEGIN\n' + '😀'.repeat(35_000) + '\nLATEST_END'
    const payload = buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, system, messages: [{ role: 'user', content: [{ type: 'text', text: latest }] }] } as unknown as PromptOptions)
    expect(payload.truncated).toBe(true)
    expect(payload.text).toContain('[system]\nBEGIN_RULES')
    expect(payload.text).toContain('END_RULES')
    expect(payload.text).toContain('LATEST_BEGIN')
    expect(payload.text).toContain('LATEST_END')
    expect(payload.text).toContain('System context was omitted')
    expect(payload.text).toContain('Part of this message was omitted')
    expect(Buffer.from(payload.text, 'utf8').toString('utf8')).toBe(payload.text)
    expect(composioArenaMessageBytes(payload.text, payload.images)).toBeLessThanOrEqual(COMPOSIO_MESSAGE_BUDGET_BYTES)
  })
  it('fails locally without retrying when essential tool declarations alone exceed the message limit', () => {
    expect(() => buildComposioPromptPayload({ provider: 'composio', model: COMPOSIO_MODEL_ID, tools: [{ name: 'oversized_tool', description: 'T'.repeat(COMPOSIO_MAX_MESSAGE_BYTES + 10_000), parameters: { type: 'object' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] } as unknown as PromptOptions)).toThrow(/single message under 262144 bytes.*tool catalog/)
  })
  it('declares all thirteen Dashboard Arena models with reasoning ladders and image input', () => {
    expect(COMPOSIO_MODEL_CATALOG).toHaveLength(13)
    const models = catalogModelOptions()
    const model = models[0]!
    expect(model).toMatchObject({
      id: 'openai/gpt-6.1-sol', name: expect.stringContaining('GPT-6.1 Sol'), supportsImages: true, supportsTools: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultContextWindow: 1_050_000, defaultMaxTokens: 128_000, maxOutputTokens: 128_000, localOutputReservationTokens: 128_000,
      fixedWireModel: 'openai/gpt-6.1-sol', localBudgetOnly: false, experimental: true,
    })
    expect(model.description).toContain('openai/gpt-6.1-sol')
    expect(model.description).toContain('1,050,000 上下文 / 128,000 最大输出')
    expect(models.find(item => item.id === 'google/gemma-4-31b-it')?.reasoningEfforts).toEqual([])
    expect(models.filter(item => !item.supportsImages)).toEqual([])
    expect(models.some(item => item.id === 'anthropic/claude-fable-5.2')).toBe(false)
    const unknown = resolveComposioModel('not/a-model')
    expect(unknown.fixedWireModel).toBe('openai/gpt-6.1-sol')
    expect(unknown.supportsTools).toBe(true)
    expect(unknown.localBudgetOnly).toBe(false)
  })
  it('uses upstream context and max-output facts with complete per-model reasoning ladders', () => {
    const byId = Object.fromEntries(catalogModelOptions().map(model => [model.id, model]))
    const expected: Record<string, [number, number, number, string[]]> = {
      'openai/gpt-6.1-sol': [1_050_000, 128_000, 128_000, ['low', 'medium', 'high', 'xhigh', 'max']],
      'openai/gpt-6.2-sol': [1_050_000, 128_000, 128_000, ['low', 'medium', 'high', 'xhigh', 'max']],
      'openai/gpt-6.2-astra': [1_050_000, 128_000, 128_000, ['low', 'medium', 'high', 'xhigh', 'max']],
      'openai/gpt-6.3-astra': [1_050_000, 128_000, 128_000, ['low', 'medium', 'high', 'xhigh', 'max']],
      'anthropic/claude-opus-5.5': [1_000_000, 128_000, 128_000, ['low', 'medium', 'high', 'xhigh', 'max']],
      'google/gemini-4-argon': [1_000_000, 1_000_000, 131_072, ['low', 'medium', 'high']],
      'google/gemini-4-carbon': [1_000_000, 1_000_000, 131_072, ['low', 'medium', 'high']],
      'google/gemini-4-hydrogen': [1_000_000, 1_000_000, 131_072, ['low', 'medium', 'high', 'xhigh']],
      'google/gemini-4-neon': [1_000_000, 1_000_000, 131_072, ['low', 'medium', 'high', 'xhigh']],
      'meta/muse-wonder-1.0': [1_048_576, 1_048_576, 131_072, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
      'moonshotai/kimi-k3.1-pro': [1_000_000, 262_144, 262_144, ['low', 'high', 'max']],
      'deepseek/deepseek-v4-pro': [1_048_600, 1_048_600, 131_072, ['none', 'low', 'high', 'max']],
      'google/gemma-4-31b-it': [256_000, 131_072, 131_072, []],
    }
    for (const [id, [context, maxOutput, defaultMaxTokens, efforts]] of Object.entries(expected)) {
      expect(byId[id]).toMatchObject({ defaultContextWindow: context, maxOutputTokens: maxOutput, defaultMaxTokens, reasoningEfforts: efforts })
    }
  })
})

describe('Composio adapter and host state', () => {
  const arenaCredential = JSON.stringify({ orgSlug: 'demo-workspace', cookie: 'wos-session=test-session-value' })
  function arenaFetch(raw: any = null) {
    return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const events = Array.isArray(raw?.events) ? raw.events : raw?.finishReason === 'tool-calls'
        ? [{ type: 'finish', finishReason: 'tool-calls' }]
        : [
          { type: 'text-delta', id: 't1', delta: 'Hello from sandbox' },
          { type: 'message-metadata', messageMetadata: { usage: { input_tokens: 12, output_tokens: 4, cached_input_tokens: 3, reasoning_tokens: 1 } } },
          { type: 'finish', finishReason: 'stop', messageMetadata: { usage: { input_tokens: 12, output_tokens: 4, cached_input_tokens: 3, reasoning_tokens: 1 } } },
        ]
      const body = events.map((event: unknown) => 'data: ' + JSON.stringify(event)).join('\n\n') + '\n\ndata: [DONE]\n\n'
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-conversation-id': 'arc_test' } })
    })
  }
  function adapterWith(raw: unknown = null, settings = defaultComposioSettings(), credential: string | null = arenaCredential) {
    const store = { read: async () => credential === null ? null : { apiKey: credential, authenticatedAt: 1 } } as unknown as ComposioCredentialStore
    const settingsStore = { read: async () => settings } as unknown as ComposioSettingsStore
    return new ComposioAdapter(store, settingsStore, { fetchFn: arenaFetch(raw) as unknown as typeof fetch })
  }
  const options = { provider: 'composio', model: COMPOSIO_MODEL_ID, maxTokens: 512, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] } as GenerateOptions
  async function collect(iter: AsyncIterable<unknown>) { const out: unknown[] = []; for await (const item of iter) out.push(item); return out }
  function sequenceFetch(responses: Array<{ text?: string; conversationId?: string; status?: number; usage?: Record<string, unknown> }>) {
    let index = 0
    return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
      const item = responses[index++] ?? { status: 500 }
      if (item.status !== undefined && item.status !== 200) return new Response('gone', { status: item.status })
      const events = [{ type: 'text-delta', delta: item.text ?? '' }, { type: 'finish', finishReason: 'stop', ...(item.usage === undefined ? {} : { messageMetadata: { usage: item.usage } }) }]
      const body = events.map((event: unknown) => 'data: ' + JSON.stringify(event)).join('\n\n') + '\n\ndata: [DONE]\n\n'
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...(item.conversationId ? { 'x-conversation-id': item.conversationId } : {}) } })
    })
  }
  function adapterWithFetch(fetchFn: any, path: string, settings = defaultComposioSettings()) {
    const store = { read: async () => ({ apiKey: arenaCredential, authenticatedAt: 1 }) } as unknown as ComposioCredentialStore
    const settingsStore = { read: async () => settings } as unknown as ComposioSettingsStore
    return new ComposioAdapter(store, settingsStore, { fetchFn, conversationStore: new ComposioConversationStore(path) })
  }
  function requestBody(fetchFn: any, index: number) { return JSON.parse(String(fetchFn.mock.calls[index]?.[1]?.body)) }
  it('emits only ordered text/usage/finish chunks with disjoint input usage', async () => {
    const chunks = await collect(adapterWith(completion).stream(options))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hello from sandbox' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello from sandbox' } },
      { type: 'usage', usage: { inputTokens: 9, outputTokens: 4, totalTokens: 16, cacheReadTokens: 3, reasoningTokens: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect(chunks.some(chunk => (chunk as { type: string }).type.includes('tool'))).toBe(false)
  })
  it('refuses upstream tool calls without emitting any DSH tool-call blocks', async () => {
    await expect(collect(adapterWith({ finishReason: 'tool-calls' }).stream(options))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
  })
  it('advertises real context, default output budget and efforts, and accepts minimal context overrides', async () => {
    const adapter = adapterWith(completion)
    const resolved = await adapter.resolveModel('composio', COMPOSIO_MODEL_ID)
    expect(resolved.context).toEqual({ contextWindow: 1_050_000 })
    expect(resolved.defaultMaxTokens).toBe(128_000)
    expect(resolved.reasoning).toEqual({ efforts: ['low', 'medium', 'high', 'xhigh', 'max'].map(name => ({ id: name, name })) })
    expect(resolved.name).toContain('openai/gpt-6.1-sol')
    expect(resolved.inputModalities).toEqual(['text', 'image'])
    expect((await adapter.resolveModel('composio', 'deepseek/deepseek-v4-pro')).inputModalities).toEqual(['text', 'image'])
    const minAdapter = adapterWith(completion, { ...defaultComposioSettings(), contextWindowOverrides: { [COMPOSIO_MODEL_ID]: COMPOSIO_MIN_CONTEXT_WINDOW } })
    const minResolved = await minAdapter.resolveModel('composio', COMPOSIO_MODEL_ID)
    expect(minResolved.context).toEqual({ contextWindow: 4416 })
    expect(minResolved.defaultMaxTokens).toBe(4096)
    await expect(collect(minAdapter.stream(options))).resolves.toHaveLength(5)
  })
  it('does not enforce the 4,096 local reservation as an upstream cap when a caller requests more', async () => {
    const chunks = await collect(adapterWith(completion).stream({ ...options, maxTokens: 8192 }))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })
  it('maps model-emitted local tool markup to DSH tool-call blocks', async () => {
    const events = [
      { type: 'text-delta', delta: 'Checking. ' },
      { type: 'text-delta', delta: '<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"PING"}}</dsh_local_tool_call>' },
      { type: 'finish', finishReason: 'stop', messageMetadata: { usage: { input_tokens: 20, output_tokens: 3 } } },
    ]
    const tool = { name: 'local_echo', description: 'Echo local text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }
    const chunks = await collect(adapterWith({ events }).stream({ ...options, tools: [tool] } as GenerateOptions))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Checking.' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Checking.' } },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: expect.stringMatching(/^call_/), name: 'local_echo', argumentsDelta: '{"text":"PING"}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: expect.stringMatching(/^call_/), name: 'local_echo', arguments: '{"text":"PING"}' } },
      { type: 'usage', usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
  })
  it('refuses undeclared local tool calls without emitting executable blocks', async () => {
    const events = [{ type: 'text-delta', delta: '<dsh_local_tool_call>{"name":"shell","arguments":{"cmd":"whoami"}}</dsh_local_tool_call>' }, { type: 'finish', finishReason: 'stop' }]
    await expect(collect(adapterWith({ events }).stream({ ...options, tools: [{ name: 'local_echo', description: 'Echo', parameters: { type: 'object' } }] } as GenerateOptions))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
  })
  it('corrects an undeclared apply_patch attempt inside the same conversation without executing it', async () => {
    const path = join(tmpdir(), 'dsh-composio-correction-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([
      { text: '<dsh_local_tool_call>{"name":"apply_patch","arguments":{"input":"*** Begin Patch"}}</dsh_local_tool_call>', conversationId: 'arc_recover', usage: { input_tokens: 10, output_tokens: 4 } },
      { text: '<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"RECOVERED"}}</dsh_local_tool_call>', conversationId: 'arc_recover', usage: { input_tokens: 20, output_tokens: 3, cached_input_tokens: 5 } },
      { text: 'The local tool ran.', conversationId: 'arc_recover' },
    ])
    const adapter = adapterWithFetch(fetchFn, path)
    const tool = { name: 'local_echo', description: 'Echo local text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }
    const initial: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Patch the file' }] }]
    const chunks = await collect(adapter.stream({ ...options, sessionId: 'local-session-correction', messages: initial, tools: [tool] } as unknown as GenerateOptions))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const first = requestBody(fetchFn, 0)
    const correction = requestBody(fetchFn, 1)
    expect(first.conversationId).toBeNull()
    expect(first.message.parts[0].text).toContain('[local_tool_protocol]')
    expect(first.message.parts[0].text).not.toContain('"name":"apply_patch"')
    expect(correction.conversationId).toBe('arc_recover')
    expect(correction.message.parts[0].text).toMatch(/^\[local_tool_correction\]/)
    expect(correction.message.parts[0].text).toContain('requested undeclared local tool "apply_patch"')
    expect(correction.message.parts[0].text).toContain('["local_echo"]')
    expect(correction.message.parts[0].text).not.toContain('[local_tool_protocol]')
    expect(correction.message.parts).toHaveLength(1)
    expect(chunks).toContainEqual({ type: 'block-end', index: 0, block: { type: 'tool-call', id: expect.stringMatching(/^call_/), name: 'local_echo', arguments: '{"text":"RECOVERED"}' } })
    expect(chunks).toContainEqual({ type: 'usage', usage: { inputTokens: 25, outputTokens: 7, totalTokens: 37, cacheReadTokens: 5 } })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(JSON.stringify(chunks)).not.toContain('apply_patch')
    const withResult: any[] = [...initial, { role: 'assistant', content: [{ type: 'tool-call', id: 'call_recovered', name: 'local_echo', arguments: '{"text":"RECOVERED"}' }] }, { role: 'tool', toolCallId: 'call_recovered', isError: false, content: [{ type: 'text', text: 'RECOVERED' }] }]
    const after = await collect(adapter.stream({ ...options, sessionId: 'local-session-correction', messages: withResult, tools: [tool] } as unknown as GenerateOptions))
    const continued = requestBody(fetchFn, 2)
    expect(continued.conversationId).toBe('arc_recover')
    expect(continued.message.parts[0].text).toBe('[local tool result id="call_recovered" error="false"]\nRECOVERED')
    expect(after).toContainEqual({ type: 'text-delta', index: 0, text: 'The local tool ran.' })
  })
  it('bounds repeated invalid tool replies without forwarding any tool call', async () => {
    const path = join(tmpdir(), 'dsh-composio-correction-limit-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const invalid = '<dsh_local_tool_call>{"name":"apply_patch","arguments":{"input":"*** Begin Patch"}}</dsh_local_tool_call>'
    const fetchFn = sequenceFetch([{ text: invalid, conversationId: 'arc_invalid' }, { text: invalid, conversationId: 'arc_invalid' }, { text: invalid, conversationId: 'arc_invalid' }])
    const adapter = adapterWithFetch(fetchFn, path)
    const tool = { name: 'code_run', description: 'Run code', parameters: { type: 'object' } }
    const error = await collect(adapter.stream({ ...options, sessionId: 'local-session-correction-limit', messages: [{ role: 'user', content: [{ type: 'text', text: 'Patch it' }] }], tools: [tool] } as unknown as GenerateOptions)).catch((failure: any) => failure)
    expect(error).toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(error.message).toContain('requested undeclared local tool "apply_patch"')
    expect(fetchFn).toHaveBeenCalledTimes(3)
    expect([0, 1, 2].map(index => requestBody(fetchFn, index).conversationId)).toEqual([null, 'arc_invalid', 'arc_invalid'])
    expect([1, 2].every(index => requestBody(fetchFn, index).message.parts[0].text.startsWith('[local_tool_correction]'))).toBe(true)
    expect([1, 2].every(index => !requestBody(fetchFn, index).message.parts[0].text.includes('[local_tool_protocol]'))).toBe(true)
  })

  it('continues the same remote conversation with only new local messages and persists the mapping', async () => {
    const path = join(tmpdir(), 'dsh-composio-cont-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([{ text: 'A1', conversationId: 'arc_same' }, { text: 'A2', conversationId: 'arc_same' }])
    const firstMessages: any[] = [
      { role: 'system', content: [{ type: 'text', text: 'VERY_LONG_LOCAL_SYSTEM_PROMPT' }] },
      { role: 'user', content: [{ type: 'text', text: 'First question' }] },
    ]
    await collect(adapterWithFetch(fetchFn, path).stream({ ...options, sessionId: 'local-session-cont', messages: firstMessages } as unknown as GenerateOptions))
    const secondMessages = [...firstMessages, { role: 'assistant', content: [{ type: 'text', text: 'A1' }] }, { role: 'user', content: [{ type: 'text', text: 'Second question' }] }]
    const out = await collect(adapterWithFetch(fetchFn, path).stream({ ...options, sessionId: 'local-session-cont', messages: secondMessages } as unknown as GenerateOptions))
    const first = requestBody(fetchFn, 0)
    const second = requestBody(fetchFn, 1)
    expect(first.conversationId).toBeNull()
    expect(first.message.parts[0].text).toContain('VERY_LONG_LOCAL_SYSTEM_PROMPT')
    expect(first.message.parts[0].text).toContain('First question')
    expect(second.conversationId).toBe('arc_same')
    expect(second.message.parts[0].text).toBe('[user]\nSecond question')
    expect(out).toContainEqual({ type: 'text-delta', index: 0, text: 'A2' })
    expect(out.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })
  it('continues a tool turn by sending only the local result when the tool catalog is unchanged', async () => {
    const path = join(tmpdir(), 'dsh-composio-tool-cont-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const tools = [{ name: 'local_echo', description: 'Echo local text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }]
    const fetchFn = sequenceFetch([
      { text: '<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"PING"}}</dsh_local_tool_call>', conversationId: 'arc_tool' },
      { text: 'The local value is PING-7429.', conversationId: 'arc_tool' },
    ])
    const adapter = adapterWithFetch(fetchFn, path)
    const initial: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Use the local tool' }] }]
    const first = await collect(adapter.stream({ ...options, sessionId: 'local-session-tool', messages: initial, tools } as unknown as GenerateOptions))
    expect(first.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    const withResult: any[] = [
      ...initial,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call_local_1', name: 'local_echo', arguments: '{"text":"PING"}' }] },
      { role: 'tool', toolCallId: 'call_local_1', isError: false, content: [{ type: 'text', text: 'LOCAL_RESULT_OK' }] },
    ]
    const second = await collect(adapter.stream({ ...options, sessionId: 'local-session-tool', messages: withResult, tools } as unknown as GenerateOptions))
    const continued = requestBody(fetchFn, 1)
    expect(requestBody(fetchFn, 0).message.parts[0].text).toContain('[local_tool_protocol]')
    expect(continued.conversationId).toBe('arc_tool')
    expect(continued.message.parts[0].text).toBe('[local tool result id="call_local_1" error="false"]\nLOCAL_RESULT_OK')
    expect(second).toContainEqual({ type: 'text-delta', index: 0, text: 'The local value is PING-7429.' })
  })
  it('sends attached images as file parts only on new turns for every model including DeepSeek', async () => {
    const path = join(tmpdir(), 'dsh-composio-image-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([
      { text: 'K7Q2', conversationId: 'arc_image' },
      { text: 'Second seen', conversationId: 'arc_image' },
      { text: 'Text only', conversationId: 'arc_image' },
    ])
    const readImage = vi.fn(async (ref: any) => ({ ref, data: Uint8Array.from([1, 2, 3]), width: 16, height: 16, mediaType: 'image/png' }))
    const attachments = { readImage } as any
    const store = { read: async () => ({ apiKey: arenaCredential, authenticatedAt: 1 }) } as unknown as ComposioCredentialStore
    const settingsStore = { read: async () => defaultComposioSettings() } as unknown as ComposioSettingsStore
    const adapter = new ComposioAdapter(store, settingsStore, { fetchFn, attachments, conversationStore: new ComposioConversationStore(path) })
    const firstMessages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Read this.' }, { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 3, width: 16, height: 16 } }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-image', messages: firstMessages } as unknown as GenerateOptions))
    const first = requestBody(fetchFn, 0)
    expect(first.conversationId).toBeNull()
    expect(first.message.parts[0].text).toContain('Read this.[image 1 attached below]')
    expect(first.message.parts.slice(1)).toEqual([{ type: 'file', mediaType: 'image/png', filename: 'image-1.png', url: 'data:image/png;base64,AQID' }])
    expect(first.message.parts[0].text).not.toContain('AQID')
    const secondMessages: any[] = [
      ...firstMessages,
      { role: 'assistant', content: [{ type: 'text', text: 'K7Q2' }] },
      { role: 'user', content: [{ type: 'text', text: 'Now this.' }, { type: 'image', attachment: { attachmentId: 'img-2', mediaType: 'image/png', bytes: 3, width: 16, height: 16 } }] },
    ]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-image', messages: secondMessages } as unknown as GenerateOptions))
    const second = requestBody(fetchFn, 1)
    expect(second.conversationId).toBe('arc_image')
    expect(second.message.parts[0].text).toContain('Now this.[image 2 attached below]')
    expect(second.message.parts[0].text).not.toContain('Read this.')
    expect(second.message.parts.slice(1)).toEqual([{ type: 'file', mediaType: 'image/png', filename: 'image-2.png', url: 'data:image/png;base64,AQID' }])
    const thirdMessages: any[] = [...secondMessages, { role: 'assistant', content: [{ type: 'text', text: 'Second seen' }] }, { role: 'user', content: [{ type: 'text', text: 'Just text.' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-image', messages: thirdMessages } as unknown as GenerateOptions))
    const third = requestBody(fetchFn, 2)
    expect(third.conversationId).toBe('arc_image')
    expect(third.message.parts).toEqual([{ type: 'text', text: '[user]\nJust text.' }])
    const deepSeekFetch = sequenceFetch([{ text: 'DeepSeek saw the image', conversationId: 'arc_deepseek_image' }])
    const deepSeek = new ComposioAdapter(store, settingsStore, { fetchFn: deepSeekFetch as unknown as typeof fetch, attachments })
    const accepted = await collect(deepSeek.stream({ ...options, model: 'deepseek/deepseek-v4-pro', sessionId: 'local-session-deepseek', messages: firstMessages } as unknown as GenerateOptions))
    expect(accepted).toContainEqual({ type: 'text-delta', index: 0, text: 'DeepSeek saw the image' })
    expect(deepSeekFetch).toHaveBeenCalledTimes(1)
    expect(requestBody(deepSeekFetch, 0).message.parts).toContainEqual({ type: 'file', mediaType: 'image/png', filename: 'image-1.png', url: 'data:image/png;base64,AQID' })
  })
  it('keeps the full local-tool protocol once per remote conversation while tool updates stay in that conversation', async () => {
    const path = join(tmpdir(), 'dsh-composio-protocol-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([
      { text: '<dsh_local_tool_call>{"name":"local_echo","arguments":{"text":"PING"}}</dsh_local_tool_call>', conversationId: 'arc_protocol' },
      { text: 'Done.', conversationId: 'arc_protocol' },
      { text: 'Again.', conversationId: 'arc_protocol' },
    ])
    const adapter = adapterWithFetch(fetchFn, path)
    const echo = { name: 'local_echo', description: 'Echo local text', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, deferLoading: true }
    const clock = { name: 'local_time', description: 'Read local time', parameters: { type: 'object' } }
    const initial: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Use the local tool' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-protocol', messages: initial, tools: [echo] } as unknown as GenerateOptions))
    const withResult: any[] = [...initial, { role: 'assistant', content: [{ type: 'tool-call', id: 'call_local_1', name: 'local_echo', arguments: '{"text":"PING"}' }] }, { role: 'tool', toolCallId: 'call_local_1', isError: false, content: [{ type: 'text', text: 'LOCAL_RESULT_OK' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-protocol', messages: withResult, tools: [{ ...echo, deferLoading: false, transientMetadata: 'ignored' }] } as unknown as GenerateOptions))
    const nextMessages: any[] = [...withResult, { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, { role: 'user', content: [{ type: 'text', text: 'Another.' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-protocol', messages: nextMessages, tools: [echo, clock] } as unknown as GenerateOptions))
    const bodies = [0, 1, 2].map(index => requestBody(fetchFn, index))
    expect(bodies.slice(1).map(body => body.conversationId)).toEqual(['arc_protocol', 'arc_protocol'])
    const count = (text: string, marker: string) => text.split(marker).length - 1
    expect(count(bodies[0].message.parts[0].text, '[local_tool_protocol]')).toBe(1)
    expect(bodies[1].message.parts[0].text).toBe('[local tool result id="call_local_1" error="false"]\nLOCAL_RESULT_OK')
    expect(bodies[2].message.parts[0].text).toContain('[user]\nAnother.')
    expect(bodies[2].message.parts[0].text).toContain('[local_tool_update]')
    expect(bodies[2].message.parts[0].text).toContain('"name":"local_time"')
    expect(count(bodies[2].message.parts[0].text, '[local_tool_protocol]')).toBe(0)
  })
  it('injects the full protocol when tools first become available and keeps the same conversation', async () => {
    const path = join(tmpdir(), 'dsh-composio-first-tools-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([{ text: 'Plain answer', conversationId: 'arc_first_tools' }, { text: 'Tool answer', conversationId: 'arc_first_tools' }])
    const adapter = adapterWithFetch(fetchFn, path)
    const initial: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-first-tools', messages: initial } as unknown as GenerateOptions))
    const withTools: any[] = [...initial, { role: 'assistant', content: [{ type: 'text', text: 'Plain answer' }] }, { role: 'user', content: [{ type: 'text', text: 'Now use a tool' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-first-tools', messages: withTools, tools: [{ name: 'local_echo', description: 'Echo', parameters: { type: 'object' } }] } as unknown as GenerateOptions))
    const second = requestBody(fetchFn, 1)
    expect(second.conversationId).toBe('arc_first_tools')
    expect(second.message.parts[0].text).toContain('[local_tool_protocol]')
    expect(second.message.parts[0].text).toContain('"name":"local_echo"')
  })
  it('reinjects the full protocol when a rebuilt conversation had no tools and tools return later', async () => {
    const path = join(tmpdir(), 'dsh-composio-rebuild-tools-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([{ text: 'Plain', conversationId: 'arc_old_tools' }, { status: 404 }, { text: 'Rebuilt', conversationId: 'arc_new_tools' }, { text: 'OK', conversationId: 'arc_new_tools' }])
    const adapter = adapterWithFetch(fetchFn, path)
    const tool = { name: 'local_echo', description: 'Echo', parameters: { type: 'object' } }
    const first: any[] = [{ role: 'user', content: [{ type: 'text', text: 'Use a tool' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-rebuild-tools', messages: first, tools: [tool] } as unknown as GenerateOptions))
    const withoutTools: any[] = [...first, { role: 'assistant', content: [{ type: 'text', text: 'Plain' }] }, { role: 'user', content: [{ type: 'text', text: 'No tools now' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-rebuild-tools', messages: withoutTools } as unknown as GenerateOptions))
    const withTools: any[] = [...withoutTools, { role: 'assistant', content: [{ type: 'text', text: 'Rebuilt' }] }, { role: 'user', content: [{ type: 'text', text: 'Use a tool again' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-rebuild-tools', messages: withTools, tools: [tool] } as unknown as GenerateOptions))
    expect([0, 1, 2, 3].map(index => requestBody(fetchFn, index).conversationId)).toEqual([null, 'arc_old_tools', null, 'arc_new_tools'])
    expect(requestBody(fetchFn, 2).message.parts[0].text).not.toContain('[local_tool_protocol]')
    expect(requestBody(fetchFn, 3).message.parts[0].text).toContain('[local_tool_protocol]')
    expect(requestBody(fetchFn, 3).message.parts[0].text).toContain('"name":"local_echo"')
  })

  it('keeps the continuation mapping after a non-404 error so retries do not create new remote conversations', async () => {
    const path = join(tmpdir(), 'dsh-composio-retry-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([{ text: 'A1', conversationId: 'arc_keep' }, { status: 500 }, { text: 'A2', conversationId: 'arc_keep' }])
    const adapter = adapterWithFetch(fetchFn, path)
    const first: any[] = [{ role: 'system', content: [{ type: 'text', text: 'Rules' }] }, { role: 'user', content: [{ type: 'text', text: 'First question' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-retry', messages: first } as unknown as GenerateOptions))
    const second: any[] = [...first, { role: 'assistant', content: [{ type: 'text', text: 'A1' }] }, { role: 'user', content: [{ type: 'text', text: 'Second question' }] }]
    await expect(collect(adapter.stream({ ...options, sessionId: 'local-session-retry', messages: second } as unknown as GenerateOptions))).rejects.toMatchObject({ code: 'SERVER' })
    await expect(collect(adapter.stream({ ...options, sessionId: 'local-session-retry', messages: second } as unknown as GenerateOptions))).resolves.toContainEqual({ type: 'text-delta', index: 0, text: 'A2' })
    expect([0, 1, 2].map(index => requestBody(fetchFn, index).conversationId)).toEqual([null, 'arc_keep', 'arc_keep'])
    expect(requestBody(fetchFn, 2).message.parts[0].text).toBe('[user]\nSecond question')
  })

  it('recreates the remote conversation with full context if continuation returns 404, then resumes the replacement', async () => {
    const path = join(tmpdir(), 'dsh-composio-fallback-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'); tempFiles.push(path)
    const fetchFn = sequenceFetch([
      { text: 'A1', conversationId: 'arc_old' }, { status: 404 }, { text: 'Recovered', conversationId: 'arc_new' }, { text: 'Next', conversationId: 'arc_new' },
    ])
    const adapter = adapterWithFetch(fetchFn, path)
    const first: any[] = [{ role: 'system', content: [{ type: 'text', text: 'Original system' }] }, { role: 'user', content: [{ type: 'text', text: 'First question' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-recover', messages: first } as unknown as GenerateOptions))
    const second = [...first, { role: 'assistant', content: [{ type: 'text', text: 'A1' }] }, { role: 'user', content: [{ type: 'text', text: 'Second question' }] }]
    await expect(collect(adapter.stream({ ...options, sessionId: 'local-session-recover', messages: second } as unknown as GenerateOptions))).resolves.toContainEqual({ type: 'text-delta', index: 0, text: 'Recovered' })
    expect([0, 1, 2].map(index => requestBody(fetchFn, index).conversationId)).toEqual([null, 'arc_old', null])
    expect(requestBody(fetchFn, 2).message.parts[0].text).toContain('Original system')
    expect(requestBody(fetchFn, 2).message.parts[0].text).toContain('Second question')
    const third = [...second, { role: 'assistant', content: [{ type: 'text', text: 'Recovered' }] }, { role: 'user', content: [{ type: 'text', text: 'Third question' }] }]
    await collect(adapter.stream({ ...options, sessionId: 'local-session-recover', messages: third } as unknown as GenerateOptions))
    expect(requestBody(fetchFn, 3).conversationId).toBe('arc_new')
    expect(requestBody(fetchFn, 3).message.parts[0].text).toBe('[user]\nThird question')
  })
  it('lists models only when enabled and a stored credential exists', async () => {
    await expect(adapterWith(completion).listModels()).resolves.toHaveLength(13)
    await expect(adapterWith(completion, defaultComposioSettings(), null).listModels()).resolves.toEqual([])
    await expect(adapterWith(completion, { ...defaultComposioSettings(), enabled: false }).listModels()).resolves.toEqual([])
    await expect(adapterWith(completion, { ...defaultComposioSettings(), enabledModelIds: [] }).listModels()).resolves.toEqual([])
  })
  it('fails clearly for missing credentials, disabled settings, invalid maxTokens, and context overflow', async () => {
    await expect(collect(adapterWith(completion, defaultComposioSettings(), null).stream(options))).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL' })
    await expect(collect(adapterWith(completion, { ...defaultComposioSettings(), enabled: false }).stream(options))).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    await expect(collect(adapterWith(completion).stream({ ...options, maxTokens: 0 }))).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    const huge = { ...options, maxTokens: 4096, messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(100_000) }] }] } as GenerateOptions
    const small = { ...defaultComposioSettings(), contextWindowOverrides: { [COMPOSIO_MODEL_ID]: COMPOSIO_MIN_CONTEXT_WINDOW } }
    await expect(collect(adapterWith(completion, small).stream(huge))).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  })
  it('persists tri-state settings and reports a secret-free status DTO', async () => {
    const path = join(tmpdir(), 'dsh-composio-settings-' + process.pid + '-' + Date.now() + '.json'); tempFiles.push(path)
    const settingsStore = new ComposioSettingsStore(path)
    expect((await settingsStore.read()).enabled).toBe(true)
    const updated = await settingsStore.updateSettings({ enabled: false, enabledModelIds: [COMPOSIO_MODEL_ID], contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 16_384 } })
    expect(updated).toMatchObject({ enabled: false, enabledModelIds: [COMPOSIO_MODEL_ID], contextWindowOverrides: { [COMPOSIO_MODEL_ID]: 16_384 }, defaultReasoningEffort: null })
    const store = { read: async () => ({ apiKey: 'super-secret-key', authenticatedAt: 1 }), path: () => 'C:/host-only/composio.json' } as unknown as ComposioCredentialStore
    const status = await getComposioWebStatus(store, settingsStore)
    expect(status).toMatchObject({ providerId: 'composio', authenticated: true, enabled: false, quotaSupported: false, experimental: true, defaultReasoningEffort: null })
    expect(JSON.stringify(status)).not.toContain('super-secret-key')
    expect(status.models[0]).toMatchObject({ supportsTools: true, fixedWireModel: 'openai/gpt-6.1-sol', localOutputReservationTokens: 128000, localBudgetOnly: false })
    expect(status.models[0]?.name).toContain('openai/gpt-6.1-sol')
  })
})
