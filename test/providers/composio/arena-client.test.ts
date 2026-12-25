import { describe, expect, it, vi } from 'vitest'
import { parseComposioArenaCredentials, runComposioArena, testComposioArenaConnection } from '../../../src/host/providers/composio/arena-client.ts'
import { COMPOSIO_MESSAGE_BUDGET_BYTES, COMPOSIO_MAX_MESSAGE_BYTES, composioArenaMessageBytes } from '../../../src/host/providers/composio/arena-message.ts'

const raw = JSON.stringify({ orgSlug: 'demo-workspace', cookie: 'wos-session=very-secret-session-token' })
const sse = (events: unknown[]) => events.map(event => 'data: ' + JSON.stringify(event)).join('\n\n') + '\n\ndata: [DONE]\n\n'
function reply(events: unknown[], status = 200, headers: Record<string, string> = {}) {
  return vi.fn(async () => new Response(sse(events), { status, headers: { 'content-type': 'text/event-stream', ...headers } }))
}

describe('Composio Arena transport', () => {
  it('parses the encrypted-slot JSON and accepts a bare wos-session value', () => {
    expect(parseComposioArenaCredentials(raw)).toEqual({ orgSlug: 'demo-workspace', cookie: 'wos-session=very-secret-session-token' })
    expect(parseComposioArenaCredentials(JSON.stringify({ orgSlug: 'team_1', cookie: 'abc' })).cookie).toBe('wos-session=abc')
    expect(() => parseComposioArenaCredentials('ak_legacy')).toThrow(/missing/)
    expect(() => parseComposioArenaCredentials(JSON.stringify({ orgSlug: '../bad', cookie: 'x' }))).toThrow(/slug/)
  })

  it('posts one new Arena conversation with model, effort and prompt', async () => {
    const fetchFn = reply([
      { type: 'text-delta', delta: 'O' }, { type: 'text-delta', delta: 'K' },
      { type: 'finish', finishReason: 'stop', messageMetadata: { usage: { input_tokens: 12, output_tokens: 2, cached_input_tokens: 3, reasoning_tokens: 1 } } },
    ], 200, { 'x-conversation-id': 'arc_1' })
    const result = await runComposioArena(fetchFn as unknown as typeof fetch, raw, 'anthropic/claude-opus-5.5', 'hello', 'high')
    expect(result).toMatchObject({ text: 'OK', finishReason: 'stop', conversationId: 'arc_1', usage: { inputTokens: 9, outputTokens: 2, totalTokens: 14, cacheReadTokens: 3, reasoningTokens: 1 } })
    const [url, init] = (fetchFn as any).mock.calls[0]!
    expect(url).toBe('https://dashboard.composio.dev/api/arena')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({ 'x-org-slug': 'demo-workspace', cookie: 'wos-session=very-secret-session-token' })
    const body = JSON.parse(String(init?.body))
    expect(body).toMatchObject({ orgSlug: 'demo-workspace', conversationId: null, model: 'anthropic/claude-opus-5.5', reasoningEffort: 'high', toolChoice: 'none', message: { role: 'user', parts: [{ type: 'text', text: 'hello' }] } })
  })

  it('forwards validated images as AI SDK file parts after the prompt and rejects invalid image data before fetch', async () => {
    const fetchFn = reply([{ type: 'text-delta', delta: 'K7Q2' }, { type: 'finish', finishReason: 'stop' }], 200, { 'x-conversation-id': 'arc_image' })
    const result = await runComposioArena(fetchFn as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'Read it', undefined, undefined, 'arc_prev', [
      { mediaType: 'IMAGE/PNG', data: 'AQID', filename: 'image-1.png' },
      { mediaType: 'image/jpeg', data: 'BAUG' },
    ])
    expect(result).toMatchObject({ text: 'K7Q2', conversationId: 'arc_image' })
    const body = JSON.parse(String((fetchFn as any).mock.calls[0]?.[1]?.body))
    expect(body.conversationId).toBe('arc_prev')
    expect(body.message.parts).toEqual([
      { type: 'text', text: 'Read it' },
      { type: 'file', mediaType: 'image/png', filename: 'image-1.png', url: 'data:image/png;base64,AQID' },
      { type: 'file', mediaType: 'image/jpeg', filename: 'image.jpg', url: 'data:image/jpeg;base64,BAUG' },
    ])
    const invalid = vi.fn()
    await expect(runComposioArena(invalid as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'Read it', undefined, undefined, undefined, [{ mediaType: 'image/svg+xml', data: 'AQID' }])).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    await expect(runComposioArena(invalid as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'Read it', undefined, undefined, undefined, [{ mediaType: 'image/png', data: 'not-base64!' }])).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(invalid).not.toHaveBeenCalled()
  })

  it('continues an existing conversation and maps missing conversations to NOT_FOUND', async () => {
    const fetchFn = reply([{ type: 'text-delta', delta: 'next' }, { type: 'finish', finishReason: 'stop' }], 200, { 'x-conversation-id': 'arc_existing' })
    const result = await runComposioArena(fetchFn as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'follow up', undefined, undefined, 'arc_existing')
    expect(result).toMatchObject({ text: 'next', conversationId: 'arc_existing' })
    expect(JSON.parse(String((fetchFn as any).mock.calls[0]?.[1]?.body)).conversationId).toBe('arc_existing')
    const missing = vi.fn(async () => new Response('gone', { status: 404 }))
    await expect(runComposioArena(missing as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'follow up', undefined, undefined, 'arc_missing')).rejects.toMatchObject({ code: 'NOT_FOUND', cause: { status: 404 } })
  })
  it('surfaces terms refusal and redacts a reflected session token', async () => {
    const fetchFn = vi.fn(async () => new Response('denied very-secret-session-token; Accept the Bench terms', { status: 403 }))
    const error = await runComposioArena(fetchFn as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'hi').catch((e: unknown) => e) as { code: string; message: string }
    expect(error.code).toBe('INVALID_CREDENTIAL')
    expect(error.message).toContain('Bench terms')
    expect(error.message).not.toContain('very-secret-session-token')
  })

  it('rejects an incomplete stream and maps length to max-tokens', async () => {
    const incomplete = vi.fn(async () => new Response(sse([{ type: 'text-delta', delta: 'partial' }]), { status: 200 }))
    await expect(runComposioArena(incomplete as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'hi')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    const long = reply([{ type: 'text-delta', delta: 'cut' }, { type: 'finish', finishReason: 'length' }])
    await expect(runComposioArena(long as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'hi')).resolves.toMatchObject({ text: 'cut', finishReason: 'max-tokens' })
  })

  it('rejects server-side tool events instead of executing them through DSH', async () => {
    const fetchFn = reply([
      { type: 'tool-input-start', toolCallId: 'remote_1', toolName: 'COMPOSIO_SEARCH_TOOLS' },
      { type: 'finish', finishReason: 'tool-calls' },
    ])
    await expect(runComposioArena(fetchFn as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', 'hi')).rejects.toThrow(/server-side tool/)
  })
  it('guards the exact serialized single-message boundary before any network call', async () => {
    const boundaryLength = COMPOSIO_MESSAGE_BUDGET_BYTES - composioArenaMessageBytes('', [])
    const boundary = 'x'.repeat(boundaryLength)
    expect(composioArenaMessageBytes(boundary, [])).toBe(COMPOSIO_MESSAGE_BUDGET_BYTES)
    expect(COMPOSIO_MESSAGE_BUDGET_BYTES + 8 * 1024).toBe(COMPOSIO_MAX_MESSAGE_BYTES)
    const fetchFn = reply([{ type: 'text-delta', delta: 'OK' }, { type: 'finish', finishReason: 'stop' }])
    await expect(runComposioArena(fetchFn as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', boundary)).resolves.toMatchObject({ text: 'OK' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const blocked = vi.fn(async () => new Response('must not be called', { status: 413 }))
    await expect(runComposioArena(blocked as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', boundary + 'x')).rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('single message under 262144 bytes') })
    expect(blocked).not.toHaveBeenCalled()
    const escaped = '"\n'.repeat(70_000)
    expect(Buffer.byteLength(escaped, 'utf8')).toBeLessThan(COMPOSIO_MAX_MESSAGE_BYTES)
    expect(composioArenaMessageBytes(escaped, [])).toBeGreaterThan(COMPOSIO_MAX_MESSAGE_BYTES)
    await expect(runComposioArena(blocked as unknown as typeof fetch, raw, 'openai/gpt-6.1-sol', escaped)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(blocked).not.toHaveBeenCalled()
  })
  it('reports connection success and keeps the credential out of status errors', async () => {
    const store = { read: async () => ({ apiKey: raw }) }
    const ok = await testComposioArenaConnection(store, reply([{ type: 'text-delta', delta: 'OK' }, { type: 'finish', finishReason: 'stop' }]) as unknown as typeof fetch)
    expect(ok).toMatchObject({ connected: true, model: 'openai/gpt-6.1-sol' })
    const denied = vi.fn(async () => new Response('bad very-secret-session-token', { status: 401 }))
    const failed = await testComposioArenaConnection(store, denied as unknown as typeof fetch)
    expect(failed.connected).toBe(false)
    expect(failed.error).not.toContain('very-secret-session-token')
  })
})
