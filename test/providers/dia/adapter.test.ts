import { afterEach, describe, expect, it } from 'vitest'
import { createECDH, createHash, randomBytes } from 'node:crypto'
import { DiaAdapter, clearDiaRuntimeState } from '../../../src/host/providers/dia/adapter.ts'
import { DiaCredentialStore, DiaDeviceStore, type DiaCredentials, type DiaDeviceRecord } from '../../../src/host/providers/dia/token-store.ts'
import { DiaTransport } from '../../../src/host/providers/dia/transport.ts'
import { CHAT_PATH, KEY_PATH } from '../../../src/host/providers/dia/vendor/constants.mjs'
import { aeadSeal, buildResponseEventAad, parseContextHeader } from '../../../src/host/providers/dia/vendor/watchtower.mjs'

function memoryBackend<T>(initial: T | null) {
  let value = initial
  return { load: async () => value, save: async (next: T) => { value = next }, clear: async () => { value = null } }
}

function credentials(email: string): DiaCredentials {
  return { accessToken: 'test-access-' + email, refreshToken: 'test-refresh-' + email, expiresAt: Date.now() + 3_600_000, email, accountUuid: 'acct-' + email, authenticatedAt: Date.now() }
}

function makeAdapter(fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, email: string, overrides: Record<string, unknown> = {}) {
  const store = new DiaCredentialStore('/nonexistent/dia-test-credentials.json', memoryBackend(credentials(email)))
  const deviceStore = new DiaDeviceStore('/nonexistent/dia-test-device.json', memoryBackend<DiaDeviceRecord>(null))
  const settings = { read: async () => ({ enabled: true, enabledModelIds: null, defaultReasoningEffort: null, contextWindowOverrides: {}, ...overrides }) }
  const transport = new DiaTransport({ stateDir: '/nonexistent/dia-test-state', fetchFn })
  return new DiaAdapter(store, settings as any, { transport, deviceStore })
}

function encryptedSse(sessionKey: Buffer, context: Buffer, events: Array<[string, Record<string, unknown>]> = [
  ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 3, output_tokens: 0 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking the answer.' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-thinking' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'encrypted' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 1 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } }],
  ['message_stop', { type: 'message_stop' }],
]) {
  let frames = ''
  events.forEach(([event, data], seq) => {
    const nonce = randomBytes(12)
    const aad = buildResponseEventAad(context, { path: CHAT_PATH, seq, status: '200', event })
    const sealed = aeadSeal(sessionKey, nonce, Buffer.from(JSON.stringify(data)), aad)
    frames += 'event: ' + event + '\ndata: ' + Buffer.concat([nonce, sealed]).toString('base64') + '\n\n'
  })
  return frames
}

const chatOptions = { model: 'claude-opus-5-5', system: 'Be brief.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }], sessionId: 'test-session' } as any

afterEach(() => { clearDiaRuntimeState() })

describe('DiaAdapter offline transport', () => {
  it('performs key exchange and decrypts a text SSE turn end to end', async () => {
    const server = createECDH('prime256v1'); server.generateKeys()
    let negotiated: Buffer | null = null
    const calls2: Array<{ url: string; init?: RequestInit }> = []
    const adapter2 = makeAdapter(async (input, init) => {
      const url = String(input)
      calls2.push({ url, init })
      if (url.endsWith(KEY_PATH)) {
        const payload = JSON.parse(String(init?.body)) as { clientPublicKey: string }
        negotiated = createHash('sha256').update(server.computeSecret(Buffer.from(payload.clientPublicKey, 'base64'))).digest()
        return new Response(JSON.stringify({ serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString('base64'), encryptedSharedSecret: 'kms-blob' }), { status: 200 })
      }
      if (url.endsWith(CHAT_PATH)) {
        const requestHeaders = init?.headers as Record<string, string>
        const context = parseContextHeader(requestHeaders['x-bcny-encryption-context'])!
        return new Response(encryptedSse(negotiated as unknown as Buffer, context), { status: 200, headers: { 'x-response-encrypted': 'true' } })
      }
      throw new Error('unexpected URL')
    }, 'stream2@example.test')
    const chunks: any[] = []
    for await (const chunk of adapter2.stream(chatOptions)) chunks.push(chunk)
    expect(calls2.map(call => call.url.endsWith(KEY_PATH))).toEqual([true, false])
    expect(calls2[1].url.endsWith(CHAT_PATH)).toBe(true)
    expect((calls2[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer test-access-stream2@example.test')
    expect((calls2[0].init?.headers as Record<string, string>)['X-Dia-Device-Id']).toContain(':')
    expect(Buffer.isBuffer(calls2[1].init?.body)).toBe(true)
    expect((calls2[1].init?.headers as Record<string, string>)['x-server-data-encrypted']).toBe('kms-blob')
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Hello encrypted')
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')).toBe('Checking the answer.')
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.reason).toEqual({ kind: 'stop' })
    expect(JSON.stringify(finish?.replayState)).toContain('signed-thinking')
  })

  it('uses saved context overrides and exposes the reasoning ladder', async () => {
    const adapter = makeAdapter(async () => { throw new Error('no network expected') }, 'resolve@example.test', {
      defaultReasoningEffort: 'high', contextWindowOverrides: { 'claude-opus-5-5': 300000 },
    })
    const resolved = await adapter.resolveModel('dia', 'claude-opus-5-5')
    expect(resolved.context?.contextWindow).toBe(300000)
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(resolved.reasoning?.defaultEffort).toBe('high')
    const haiku = await adapter.resolveModel('dia', 'claude-haiku-5-5')
    expect(haiku.reasoning).toBeUndefined()
  })

  it('rewrites a streamed bridged tool call into a DSH tool-call chunk', async () => {
    const server = createECDH('prime256v1'); server.generateKeys()
    let negotiated: Buffer | null = null
    const adapter = makeAdapter(async (input, init) => {
      const url = String(input)
      if (url.endsWith(KEY_PATH)) {
        const payload = JSON.parse(String(init?.body)) as { clientPublicKey: string }
        negotiated = createHash('sha256').update(server.computeSecret(Buffer.from(payload.clientPublicKey, 'base64'))).digest()
        return new Response(JSON.stringify({ serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString('base64'), encryptedSharedSecret: 'kms-tool' }), { status: 200 })
      }
      if (url.endsWith(CHAT_PATH)) {
        const context = parseContextHeader((init?.headers as Record<string, string>)['x-bcny-encryption-context'])!
        const events: Array<[string, Record<string, unknown>]> = [
          ['message_start', { type: 'message_start', message: { id: 'msg_tool', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 4, output_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking. ' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '<client_tool_call>{"name":"code_run",' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '"input":{"code":"1+1"}}</client_tool_call>' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }],
          ['message_stop', { type: 'message_stop' }],
        ]
        return new Response(encryptedSse(negotiated as unknown as Buffer, context, events), { status: 200, headers: { 'x-response-encrypted': 'true' } })
      }
      throw new Error('unexpected URL')
    }, 'tools@example.test')
    const chunks: any[] = []
    const options = { ...chatOptions, tools: [{ name: 'code_run', description: 'Run code', parameters: { type: 'object', properties: {} } }] }
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Checking. ')
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta').map(chunk => chunk.argumentsDelta).join('')).toBe('{"code":"1+1"}')
    expect(chunks.some(chunk => chunk.type === 'tool-call-delta' && chunk.name === 'code_run')).toBe(true)
    expect(chunks.find(chunk => chunk.type === 'finish')?.reason).toEqual({ kind: 'tool-calls' })
  })

  it('recovers printed invoke XML, collapses duplicates, and hides markup only in displayed reasoning', async () => {
    const server = createECDH('prime256v1'); server.generateKeys()
    let negotiated: Buffer | null = null
    const raw = '<invoke name="code_run"><parameter name="code">1+2</parameter></invoke>'
    const adapter = makeAdapter(async (input, init) => {
      const url = String(input)
      if (url.endsWith(KEY_PATH)) {
        const payload = JSON.parse(String(init?.body)) as { clientPublicKey: string }
        negotiated = createHash('sha256').update(server.computeSecret(Buffer.from(payload.clientPublicKey, 'base64'))).digest()
        return new Response(JSON.stringify({ serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString('base64'), encryptedSharedSecret: 'kms-printed' }), { status: 200 })
      }
      if (url.endsWith(CHAT_PATH)) {
        const context = parseContextHeader((init?.headers as Record<string, string>)['x-bcny-encryption-context'])!
        const events: Array<[string, Record<string, unknown>]> = [
          ['message_start', { type: 'message_start', message: { id: 'msg_printed', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 4, output_tokens: 0 } } }],
          ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking. ' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: raw } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: raw } }],
          ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-original' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 0 }],
          ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Reading. ' } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: raw } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: raw } }],
          ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' Done.' } }],
          ['content_block_stop', { type: 'content_block_stop', index: 1 }],
          ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } }],
          ['message_stop', { type: 'message_stop' }],
        ]
        return new Response(encryptedSse(negotiated as unknown as Buffer, context, events), { status: 200, headers: { 'x-response-encrypted': 'true' } })
      }
      throw new Error('unexpected URL')
    }, 'printed@example.test')
    const chunks: any[] = []
    const options = { ...chatOptions, tools: [{ name: 'code_run', description: 'Run code', parameters: { type: 'object', properties: {} } }] }
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Reading.  Done.')
    expect(chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')).toBe('Checking. ')
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta' && (chunk.argumentsDelta ?? '').includes('1+2'))).toHaveLength(1)
    expect(chunks.filter(chunk => chunk.type === 'tool-call-delta').map(chunk => chunk.argumentsDelta).join('')).toBe('{"code":"1+2"}')
    expect(chunks.find(chunk => chunk.type === 'finish')?.reason).toEqual({ kind: 'tool-calls' })
    const finishText = JSON.stringify(chunks.find(chunk => chunk.type === 'finish')?.replayState)
    expect(finishText).toContain('signed-original')
    expect(finishText).toContain('invoke name')
    expect(JSON.stringify(chunks.filter(chunk => chunk.type === 'block-end' || chunk.type === 'reasoning-delta'))).not.toContain('<invoke')
  })

  it.each([403, 470])('sends HTTP %i once, maps it safely, and blocks retries during cooldown', async status => {
    let calls = 0
    let chatCalls = 0
    const server = createECDH('prime256v1'); server.generateKeys()
    const adapter = makeAdapter(async (input, init) => {
      calls += 1
      const url = String(input)
      if (url.endsWith(KEY_PATH)) {
        const payload = JSON.parse(String(init?.body)) as { clientPublicKey: string }
        server.computeSecret(Buffer.from(payload.clientPublicKey, 'base64'))
        return new Response(JSON.stringify({ serverEphemeralPublicKey: server.getPublicKey().subarray(1).toString('base64'), encryptedSharedSecret: 'kms' }), { status: 200 })
      }
      chatCalls += 1
      return new Response('counterabuse upstream diagnostic sensitive marker', { status })
    }, 'blocked-' + status + '@example.test')
    async function drain(): Promise<void> { for await (const _chunk of adapter.stream(chatOptions)) { /* no chunks on failure */ } }
    await expect(drain()).rejects.toMatchObject({ code: 'PROVIDER_ERROR' })
    expect(calls).toBe(2)
    expect(chatCalls).toBe(1)
    const retryError = await drain().then(() => null, (error: unknown) => error) as { code?: string; message?: string }
    expect(retryError?.code).toBe('RATE_LIMIT')
    expect(String(retryError?.message)).not.toContain('sensitive marker')
    expect(calls).toBe(2)
    expect(chatCalls).toBe(1)
  })
})