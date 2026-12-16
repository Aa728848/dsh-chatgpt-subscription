import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions as MapperGenerateOptions } from '../../../src/host/common/llm-compat.ts'
import {
  CODEX_WEBSOCKET_LITE_METADATA_KEY,
  CODEX_WEBSOCKET_MAX_AGE_MS,
  CODEX_WEBSOCKET_STREAM_START_METADATA_KEY,
  CodexWebSocketTransport,
  codexWebSocketEnabled,
  type CodexWebSocketRequest,
} from '../../../src/host/providers/codex-chatgpt/codex-websocket.ts'
import {
  DEFAULT_MAX_REQUEST_IMAGE_BYTES,
  buildResponsesPayload,
  buildResponsesPayloadDeferringImages,
} from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { ResponsesClient } from '../../../src/host/providers/codex-chatgpt/responses-client.ts'
import { OAuthService } from '../../../src/host/providers/codex-chatgpt/oauth-service.ts'
import { MemoryTokenStore } from '../../../src/host/infra/storage/token-store.ts'
import { startMiniWebSocketServer, type MiniSocket, type MiniWebSocketServer } from '../../support/mini-websocket-server.ts'

let server: MiniWebSocketServer
const transports: CodexWebSocketTransport[] = []

beforeEach(async () => {
  server = await startMiniWebSocketServer()
})

afterEach(async () => {
  for (const transport of transports.splice(0)) transport.dispose()
  await server.close()
})

function transportFor(options: ConstructorParameters<typeof CodexWebSocketTransport>[0] = {}): CodexWebSocketTransport {
  const transport = new CodexWebSocketTransport({ url: server.url, ...options })
  transports.push(transport)
  return transport
}

const developer = { type: 'message', id: 'msg_dev', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] }

function user(text: string): Record<string, unknown> {
  return { role: 'user', content: [{ type: 'input_text', text }] }
}

/** The output item the test server answers with, so a history can replay it exactly. */
function answer(id: string, text: string): Record<string, unknown> {
  return { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
}

function body(input: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: 'gpt-6.2-sol',
    stream: true,
    input,
    tool_choice: 'auto',
    parallel_tool_calls: false,
    store: false,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 'conversation',
    ...extra,
  }
}

function request(input: unknown[], extra: Partial<CodexWebSocketRequest> = {}): CodexWebSocketRequest {
  return { key: 'conversation', payload: body(input), useResponsesLite: false, ...extra }
}

const context = { headers: { authorization: 'Bearer test-token' } }

function replyCompleted(socket: MiniSocket, id: string, text: string): void {
  socket.sendJson({ type: 'codex.rate_limits', rate_limits: {} })
  socket.sendJson({ type: 'response.created', response: { id, status: 'in_progress' } })
  socket.sendJson({ type: 'response.output_text.delta', delta: text })
  socket.sendJson({
    type: 'response.completed',
    response: { id, status: 'completed', output: [answer(id, text)], usage: { input_tokens: 10, output_tokens: 2 } },
  })
}

/** Answer every request with the next id; the text echoes the id. */
function answerInOrder(...ids: string[]): void {
  let next = 0
  server.onMessage = (socket) => {
    const id = ids[Math.min(next, ids.length - 1)]!
    next += 1
    replyCompleted(socket, id, id)
  }
}

function frames(socket: MiniSocket | undefined): Array<Record<string, unknown>> {
  return (socket?.messages ?? []).map((text) => JSON.parse(text) as Record<string, unknown>)
}

/** What the backend sends once a connection has been open for 60 minutes, even mid-response. */
const connectionLimitError = {
  type: 'error',
  status: 400,
  error: {
    type: 'invalid_request_error',
    code: 'websocket_connection_limit_reached',
    message: 'Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.',
  },
}

/** The same limit carried by the terminal event of a response that had already started. */
const connectionLimitFailure = {
  type: 'response.failed',
  response: { id: 'resp_cut', status: 'failed', error: connectionLimitError.error },
}

/** The first socket streams part of a response and is then cut off by the connection limit. */
function cutOffFirstResponse(): void {
  server.onMessage = (socket) => {
    if (socket.index === 0) {
      socket.sendJson({ type: 'response.created', response: { id: 'resp_cut', status: 'in_progress' } })
      socket.sendJson({ type: 'response.output_text.delta', delta: 'partial' })
      socket.sendJson(connectionLimitError)
      return
    }
    replyCompleted(socket, 'resp_2', 'resp_2')
  }
}

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Codex WebSocket transport', () => {
  it('sends the first request in full and a continuation with only the new items', async () => {
    answerInOrder('resp_1', 'resp_2')
    const transport = transportFor()

    const first = await transport.open(request([developer, user('hello')], { useResponsesLite: true }), context)
    expect(first?.status).toBe(200)
    const firstEvents = await first!.text()
    // Informational events that precede the response are delivered once it starts.
    expect(firstEvents).toContain('"codex.rate_limits"')
    expect(firstEvents).toContain('"response.completed"')

    const second = await transport.open(
      request([developer, user('hello'), answer('resp_1', 'resp_1'), user('and now?')], { useResponsesLite: true }),
      context,
    )
    expect(await second!.text()).toContain('resp_2')

    expect(server.sockets).toHaveLength(1)
    expect(server.sockets[0]!.headers.authorization).toBe('Bearer test-token')
    const [full, continuation] = frames(server.sockets[0])
    expect(full).toMatchObject({
      type: 'response.create',
      model: 'gpt-6.2-sol',
      input: [developer, user('hello')],
      client_metadata: { [CODEX_WEBSOCKET_LITE_METADATA_KEY]: 'true', [CODEX_WEBSOCKET_STREAM_START_METADATA_KEY]: expect.any(String) },
    })
    expect(Number((full.client_metadata as Record<string, string>)[CODEX_WEBSOCKET_STREAM_START_METADATA_KEY])).toBeGreaterThan(0)
    expect(full).not.toHaveProperty('previous_response_id')
    expect(continuation).toMatchObject({ previous_response_id: 'resp_1', input: [user('and now?')], store: false })
  })

  it('sends in full when the history no longer extends what the connection holds', async () => {
    answerInOrder('resp_1', 'resp_2', 'resp_3')
    const transport = transportFor()
    await (await transport.open(request([developer, user('hello')]), context))!.text()

    // An edited earlier message: the connection's context is no longer this conversation.
    await (await transport.open(request([developer, user('hello, edited'), answer('resp_1', 'resp_1'), user('next')]), context))!.text()
    // A changed request field (reasoning) also starts over.
    const changed = request([developer, user('hello, edited'), answer('resp_1', 'resp_1'), user('next'), answer('resp_2', 'resp_2'), user('more')])
    await (await transport.open({ ...changed, payload: { ...changed.payload, reasoning: { effort: 'high' } } }, context))!.text()

    const sent = frames(server.sockets[0])
    expect(sent).toHaveLength(3)
    for (const frame of sent) expect(frame).not.toHaveProperty('previous_response_id')
    expect((sent[1]!.input as unknown[])).toHaveLength(4)
    expect((sent[2]!.input as unknown[])).toHaveLength(6)
  })

  it('resends in full on a new socket when the backend no longer holds the continuation', async () => {
    let answered = 0
    server.onMessage = (socket, text) => {
      if ((JSON.parse(text) as Record<string, unknown>).previous_response_id !== undefined) {
        // What the backend says for a continuation the connection cannot resolve, before it closes.
        socket.sendJson({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: 'Invalid `previous_response_id`.' } })
        socket.destroy()
        return
      }
      answered += 1
      replyCompleted(socket, `resp_${answered}`, `resp_${answered}`)
    }
    const transport = transportFor()
    await (await transport.open(request([developer, user('hello')]), context))!.text()
    const resent = await transport.open(request([developer, user('hello'), answer('resp_1', 'resp_1'), user('again')]), context)

    expect(await resent!.text()).toContain('resp_2')
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[0])[1]).toMatchObject({ previous_response_id: 'resp_1' })
    const full = frames(server.sockets[1])[0]!
    expect(full).not.toHaveProperty('previous_response_id')
    expect(full.input).toHaveLength(4)
  })

  it('turns an error the backend states before the response into that HTTP status', async () => {
    server.onMessage = (socket) => {
      socket.sendJson({
        type: 'error',
        status: 429,
        error: { type: 'rate_limit_error', message: 'slow down' },
        headers: { 'retry-after': '7' },
      })
    }
    const response = await transportFor().open(request([developer, user('hello')]), context)

    expect(response?.status).toBe(429)
    expect(response?.headers.get('retry-after')).toBe('7')
    expect(await response!.text()).toContain('slow down')
  })

  it('leaves the request to HTTP and disables WebSocket for that conversation for the rest of the session', async () => {
    server.onMessage = (socket) => socket.destroy()
    const transport = transportFor()

    expect(await transport.open(request([developer, user('hello')]), context)).toBeNull()
    expect(transport.available('conversation')).toBe(false)
    expect(transport.available('another-conversation')).toBe(true)
    expect(await transport.open(request([developer, user('hello')]), context)).toBeNull()
  })

  it('resends on a fresh socket when a kept connection drops before the response starts', async () => {
    server.onMessage = (socket) => {
      // The backend let the idle connection go just as the next request went out.
      if (socket.index === 0 && socket.messages.length === 2) {
        socket.destroy()
        return
      }
      replyCompleted(socket, `resp_${socket.index}_${socket.messages.length}`, 'ok')
    }
    const transport = transportFor()
    await (await transport.open(request([developer, user('hello')]), context))!.text()
    const second = await transport.open(request([developer, user('hello'), answer('resp_0_1', 'ok'), user('again')]), context)

    expect(await second!.text()).toContain('resp_1_1')
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
    expect(transport.available()).toBe(true)
  })

  it('replaces a connection nearing the 60-minute limit between requests and sends in full', async () => {
    answerInOrder('resp_1', 'resp_2', 'resp_3')
    let clock = 0
    const transport = transportFor({ now: () => clock })
    await (await transport.open(request([developer, user('hello')]), context))!.text()

    clock = CODEX_WEBSOCKET_MAX_AGE_MS - 1
    const young = request([developer, user('hello'), answer('resp_1', 'resp_1'), user('again')])
    expect(transport.continues(young)).toBe(true)
    await (await transport.open(young, context))!.text()

    clock = CODEX_WEBSOCKET_MAX_AGE_MS
    const aged = request([developer, user('hello'), answer('resp_1', 'resp_1'), user('again'), answer('resp_2', 'resp_2'), user('later')])
    expect(transport.continues(aged)).toBe(false)
    expect(await (await transport.open(aged, context))!.text()).toContain('resp_3')

    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[0])[1]).toMatchObject({ previous_response_id: 'resp_1' })
    const full = frames(server.sockets[1])[0]!
    expect(full).not.toHaveProperty('previous_response_id')
    expect(full.input).toHaveLength(6)
    await until(() => server.sockets[0]!.closed)
    expect(transport.available('conversation')).toBe(true)
  })

  it('resends in full on a new socket when the connection limit is reported before the response starts', async () => {
    server.onMessage = (socket) => {
      if (socket.index === 0 && socket.messages.length === 2) {
        socket.sendJson(connectionLimitError)
        return
      }
      replyCompleted(socket, `resp_${socket.index}_${socket.messages.length}`, 'ok')
    }
    const transport = transportFor()
    await (await transport.open(request([developer, user('hello')]), context))!.text()
    const second = await transport.open(request([developer, user('hello'), answer('resp_0_1', 'ok'), user('again')]), context)

    expect(await second!.text()).toContain('resp_1_1')
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
    expect(transport.available('conversation')).toBe(true)
  })

  it('fails a response the connection limit cuts off, retires the socket and keeps the conversation on the WebSocket', async () => {
    cutOffFirstResponse()
    const transport = transportFor()
    const cut = await transport.open(request([developer, user('hello')]), context)

    await expect(cut!.text()).rejects.toThrow(/websocket_connection_limit_reached/)
    await until(() => server.sockets[0]!.closed)
    expect(transport.available('conversation')).toBe(true)

    const retried = await transport.open(request([developer, user('hello')]), context)
    expect(await retried!.text()).toContain('resp_2')
    expect(server.sockets).toHaveLength(2)
    const full = frames(server.sockets[1])[0]!
    expect(full).not.toHaveProperty('previous_response_id')
    expect(full.input).toEqual([developer, user('hello')])
  })

  it('treats a connection limit carried by response.failed after the response started as a transport failure', async () => {
    server.onMessage = (socket) => {
      if (socket.index === 0) {
        socket.sendJson({ type: 'response.created', response: { id: 'resp_cut', status: 'in_progress' } })
        socket.sendJson(connectionLimitFailure)
        return
      }
      replyCompleted(socket, 'resp_2', 'resp_2')
    }
    const transport = transportFor()
    const cut = await transport.open(request([developer, user('hello')]), context)

    await expect(cut!.text()).rejects.toThrow(/websocket_connection_limit_reached/)
    await until(() => server.sockets[0]!.closed)
    expect(transport.available('conversation')).toBe(true)
    const retried = await transport.open(request([developer, user('hello')]), context)
    expect(await retried!.text()).toContain('resp_2')
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
  })

  it('recognizes a connection limit carried by response.failed before the response starts', async () => {
    server.onMessage = (socket) => {
      if (socket.index === 0) {
        socket.sendJson(connectionLimitFailure)
        return
      }
      replyCompleted(socket, 'resp_1', 'ok')
    }
    const transport = transportFor()
    expect(await (await transport.open(request([developer, user('hello')]), context))!.text()).toContain('resp_1')
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
  })

  it('keeps the HTTP fallback session-scoped after the upgrade fails', async () => {
    server.rejectUpgrades(426)
    const transport = transportFor()
    expect(await transport.open(request([developer, user('hello')]), context)).toBeNull()
    expect(transport.available('conversation')).toBe(false)
    expect(transport.available('another-conversation')).toBe(true)
    expect(await transport.open({ ...request([developer, user('hello')]), key: 'another-conversation' }, context)).toBeNull()
    expect(transport.available('another-conversation')).toBe(false)
  })

  it('bounds images only in the items a request actually sends', async () => {
    answerInOrder('resp_1', 'resp_2')
    const boundImages = vi.fn()
    const transport = transportFor()
    await (await transport.open(request([developer, user('a')], { boundImages }), context))!.text()
    await (await transport.open(request([developer, user('a'), answer('resp_1', 'resp_1'), user('b')], { boundImages }), context))!.text()

    expect(boundImages.mock.calls.map(([, from]) => from)).toEqual([0, 3])
  })

  it('leaves a request larger than the size the backend states to HTTP', async () => {
    answerInOrder('resp_1')
    server.upgradeHeaders = { 'x-codex-websocket-max-message-bytes': '64' }
    const transport = transportFor()

    expect(await transport.open(request([developer, user('x'.repeat(200))]), context)).toBeNull()
    expect(server.sockets).toHaveLength(1)
    expect(server.sockets[0]!.messages).toHaveLength(0)
    // Size is about this request only, so the transport stays available.
    expect(transport.available()).toBe(true)
  })

  it('closes the socket when the reader stops early, and starts over on the next request', async () => {
    server.onMessage = (socket) => {
      if (socket.index === 0) {
        socket.sendJson({ type: 'response.created', response: { id: 'resp_1' } })
        socket.sendJson({ type: 'response.output_text.delta', delta: 'partial' })
        return
      }
      replyCompleted(socket, 'resp_2', 'resp_2')
    }
    const transport = transportFor()
    const first = await transport.open(request([developer, user('hello')]), context)
    const reader = first!.body!.getReader()
    await reader.read()
    await reader.cancel()
    await until(() => server.sockets[0]!.closed)

    await (await transport.open(request([developer, user('hello'), answer('resp_1', 'partial'), user('again')]), context))!.text()
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
  })

  it('leaves a concurrent request of the same conversation to HTTP', async () => {
    server.onMessage = (socket) => socket.sendJson({ type: 'response.created', response: { id: 'resp_1' } })
    const transport = transportFor()
    const first = await transport.open(request([developer, user('hello')]), context)

    expect(await transport.open(request([developer, user('other')]), context)).toBeNull()
    await first!.body!.cancel()
  })

  it('is on by default and follows the deployment override first', () => {
    expect(codexWebSocketEnabled({} as NodeJS.ProcessEnv, undefined)).toBe(true)
    expect(codexWebSocketEnabled({} as NodeJS.ProcessEnv, false)).toBe(false)
    expect(codexWebSocketEnabled({ DSH_CODEX_WEBSOCKET: '0' } as NodeJS.ProcessEnv, true)).toBe(false)
    expect(codexWebSocketEnabled({ DSH_CODEX_WEBSOCKET: 'on' } as NodeJS.ProcessEnv, false)).toBe(true)
    expect(codexWebSocketEnabled({ DSH_CODEX_WEBSOCKET: 'maybe' } as NodeJS.ProcessEnv, false)).toBe(false)
  })
})

describe('Codex client over the WebSocket', () => {
  const capabilities = () => ({ useResponsesLite: true, contextWindow: null, autoCompactTokenLimit: null, compHash: null })
  const conversation = { provider: 'codex-chatgpt', model: 'gpt-6.2-sol', system: 'base instructions', sessionId: 'conversation-1' }

  async function signedIn(): Promise<OAuthService> {
    const store = new MemoryTokenStore()
    await store.save({ accessToken: 'test-token', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000 })
    return new OAuthService(store)
  }

  it('continues a conversation turn by turn and keeps side requests on HTTP', async () => {
    answerInOrder('resp_1', 'resp_2')
    const fetchFn = vi.fn<typeof fetch>(async () => sse([{ type: 'response.completed', response: { id: 'http', output: [] } }]))
    const client = new ResponsesClient(await signedIn(), { readImage: async () => { throw new Error('unused') } }, {
      fetchFn,
      webSocket: transportFor(),
    })
    const hello = { role: 'user', content: [{ type: 'text', text: 'hello' }] }

    const first = await collect(client.stream({ ...conversation, messages: [hello] } as unknown as GenerateOptions, capabilities))
    const finish = first.find((chunk) => chunk.type === 'finish') as Extract<StreamChunk, { type: 'finish' }>
    const assistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'resp_1' }],
      source: { kind: 'model', provider: 'codex-chatgpt', model: 'gpt-6.2-sol', replayState: finish.replayState },
    }
    const second = await collect(client.stream({
      ...conversation,
      messages: [hello, assistant, { role: 'user', content: [{ type: 'text', text: 'and now?' }] }],
    } as unknown as GenerateOptions, capabilities))
    expect(second.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'resp_2')).toBe(true)
    // A side request (here a title) never joins the conversation's chain.
    await collect(client.stream({ ...conversation, purpose: 'title', messages: [hello] } as unknown as GenerateOptions, capabilities))

    expect(server.sockets).toHaveLength(1)
    expect(server.sockets[0]!.headers['openai-beta']).toBe('responses_websockets=2026-02-06')
    const [full, continuation] = frames(server.sockets[0])
    expect(full).not.toHaveProperty('previous_response_id')
    expect(continuation).toMatchObject({
      previous_response_id: 'resp_1',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'and now?' }] }],
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('falls back to HTTP when the WebSocket cannot connect', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => sse([
      { type: 'response.output_text.delta', delta: 'over http' },
      { type: 'response.completed', response: { id: 'http', output: [] } },
    ]))
    const unreachable = new CodexWebSocketTransport({ url: 'ws://127.0.0.1:9/backend-api/codex/responses', connectTimeoutMs: 2_000 })
    transports.push(unreachable)
    const client = new ResponsesClient(await signedIn(), { readImage: async () => { throw new Error('unused') } }, {
      fetchFn,
      webSocket: unreachable,
    })

    const chunks = await collect(client.stream({
      ...conversation,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as unknown as GenerateOptions, capabilities))
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'over http')).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(unreachable.available()).toBe(false)
  })

  it('falls back to HTTP in the same request when a new connection never sends its first event', async () => {
    server.onMessage = () => undefined
    const fetchFn = vi.fn<typeof fetch>(async () => sse([
      { type: 'response.output_text.delta', delta: 'over http after timeout' },
      { type: 'response.completed', response: { id: 'http', output: [] } },
    ]))
    const silent = transportFor({ firstEventTimeoutMs: 30 })
    const client = new ResponsesClient(await signedIn(), { readImage: async () => { throw new Error('unused') } }, {
      fetchFn,
      webSocket: silent,
    })

    const chunks = await collect(client.stream({
      ...conversation,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as unknown as GenerateOptions, capabilities))
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'over http after timeout')).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(silent.available()).toBe(false)
  })

  it('reports a response the connection limit cuts off as a retryable transport failure, and the retry starts a new connection', async () => {
    cutOffFirstResponse()
    const fetchFn = vi.fn<typeof fetch>()
    const client = new ResponsesClient(await signedIn(), { readImage: async () => { throw new Error('unused') } }, {
      fetchFn,
      webSocket: transportFor(),
    })
    const turn = {
      ...conversation,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    } as unknown as GenerateOptions

    // TRANSPORT is in the line's retry policy, so DSH repeats the step.
    await expect(collect(client.stream(turn, capabilities))).rejects.toMatchObject({ code: 'TRANSPORT' })
    const retried = await collect(client.stream(turn, capabilities))

    expect(retried.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'resp_2')).toBe(true)
    expect(server.sockets).toHaveLength(2)
    expect(frames(server.sockets[1])[0]).not.toHaveProperty('previous_response_id')
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('Codex image budget on a WebSocket continuation', () => {
  // Four pasted images of 600 KB each: 3.2 MB of base64 against the 2 MiB default budget.
  const perImage = 600_000
  const messages = Array.from({ length: 4 }, (_, index) => ({
    id: `m${index}`,
    role: 'user' as const,
    source: { kind: 'user' },
    content: [{
      type: 'image' as const,
      attachment: { attachmentId: `img${index}`, mediaType: 'image/png', bytes: perImage, width: 1, height: 1 },
    }],
  }))
  const options = { provider: 'codex-chatgpt', model: 'gpt-6-sol', messages } as unknown as MapperGenerateOptions
  const attachments = { readImage: async (ref: { attachmentId: string }) => ({ ref, data: new Uint8Array(perImage) }) }

  it('counts only the items a continuation sends, and bounds a full request exactly as HTTP does', async () => {
    const recorded: Array<ReadonlySet<string>> = []
    const deferred = await buildResponsesPayloadDeferringImages(options, attachments as never, {}, null, false, null, undefined, {
      onImageKeysDropped: (keys) => recorded.push(keys),
    })
    expect(omitted(deferred.payload.input)).toBe(0)

    // The last two pictures are new; the first two are already in the connection.
    const from = deferred.payload.input.findIndex((item) => JSON.stringify(item).includes('input_image')) + 2
    deferred.images.bound(deferred.payload.input, from)
    expect(omitted(deferred.payload.input)).toBe(0)
    expect(recorded).toHaveLength(0)

    // Sent in full, the same budget applies to the whole input, identical to the HTTP payload.
    deferred.images.bound(deferred.payload.input, 0)
    const http = await buildResponsesPayload(options, attachments as never)
    expect(deferred.payload.input).toEqual(http.input)
    expect(omitted(http.input)).toBeGreaterThan(0)
    expect(recorded).toHaveLength(1)
    expect(DEFAULT_MAX_REQUEST_IMAGE_BYTES).toBeLessThan(4 * Math.ceil(perImage / 3) * 4)
  })
})

function omitted(input: Array<Record<string, unknown>>): number {
  let count = 0
  for (const item of input) {
    if (!Array.isArray(item.content)) continue
    for (const block of item.content as Array<Record<string, unknown>>) {
      if (block.type === 'input_text' && String(block.text).startsWith('[image omitted')) count += 1
    }
  }
  return count
}

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const result: StreamChunk[] = []
  for await (const chunk of iterable) result.push(chunk)
  return result
}
