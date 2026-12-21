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

function makeAdapter(fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>, email: string) {
  const store = new DiaCredentialStore('/nonexistent/dia-test-credentials.json', memoryBackend(credentials(email)))
  const deviceStore = new DiaDeviceStore('/nonexistent/dia-test-device.json', memoryBackend<DiaDeviceRecord>(null))
  const settings = { read: async () => ({ enabled: true, enabledModelIds: null }) }
  const transport = new DiaTransport({ stateDir: '/nonexistent/dia-test-state', fetchFn })
  return new DiaAdapter(store, settings as any, { transport, deviceStore })
}

function encryptedSse(sessionKey: Buffer, context: Buffer): string {
  const events: Array<[string, Record<string, unknown>]> = [
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 3, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'encrypted' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }],
    ['message_stop', { type: 'message_stop' }],
  ]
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
    expect(chunks.some(chunk => chunk.type === 'finish')).toBe(true)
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
