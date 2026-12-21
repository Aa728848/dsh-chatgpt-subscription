import { describe, expect, it } from 'vitest'
import { createECDH, createHash, randomBytes } from 'node:crypto'
import {
  aeadOpen, aeadSeal, buildRequestBodyAad, buildResponseEventAad, contextHeader,
  generateClientKeyPair, newContext, openEvent, parseContextHeader, sealBody,
} from '../../../src/host/providers/dia/vendor/watchtower.mjs'
import { createSseDecryptor } from '../../../src/host/providers/dia/vendor/client.mjs'

const PATH = '/claude/messages'

describe('Dia Watchtower crypto', () => {
  it('seals and opens a request body, and rejects tampering', () => {
    const key = randomBytes(32)
    const context = newContext()
    const plaintext = Buffer.from(JSON.stringify({ model: 'claude-opus-5-5', messages: [] }))
    const wire = sealBody(plaintext, key, context, PATH)
    expect(wire.length).toBeGreaterThan(12 + 16)
    const opened = aeadOpen(key, wire.subarray(0, 12), wire.subarray(12), buildRequestBodyAad(context, PATH))
    expect(opened.equals(plaintext)).toBe(true)
    const tampered = Buffer.from(wire)
    tampered[tampered.length - 1] ^= 0x01
    expect(() => aeadOpen(key, tampered.subarray(0, 12), tampered.subarray(12), buildRequestBodyAad(context, PATH))).toThrow()
    expect(() => aeadOpen(randomBytes(32), wire.subarray(0, 12), wire.subarray(12), buildRequestBodyAad(context, PATH))).toThrow()
  })

  it('round-trips a response SSE event and binds its sequence and event name', () => {
    const key = randomBytes(32)
    const context = newContext()
    const raw = Buffer.from(JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }))
    const nonce = randomBytes(12)
    const aad = buildResponseEventAad(context, { path: PATH, seq: 0, status: '200', event: 'content_block_delta' })
    const sealed = aeadSeal(key, nonce, raw, aad)
    expect(aeadOpen(key, nonce, sealed, aad).equals(raw)).toBe(true)
    expect(() => aeadOpen(key, nonce, Buffer.concat([sealed.subarray(0, -1), Buffer.from([sealed[sealed.length - 1] ^ 1])]), aad)).toThrow()
    expect(() => aeadOpen(key, nonce, sealed, buildResponseEventAad(context, { path: PATH, seq: 1, status: '200', event: 'content_block_delta' }))).toThrow()
    const wire = Buffer.concat([nonce, sealed]).toString('base64')
    expect(openEvent(wire, key, context, { path: PATH, seq: 0, status: '200', event: 'content_block_delta' }).equals(raw)).toBe(true)
    const decryptor = createSseDecryptor({ sessionKey: key, context, path: PATH })
    const frames = decryptor.push('event: content_block_delta\ndata: ' + wire + '\n\n')
    expect(frames).toEqual([{ event: 'content_block_delta', json: raw.toString('utf8') }])
    expect(decryptor.seq).toBe(1)
    expect(decryptor.dropped).toBe(0)
  })

  it('derives the same P-256 session key on both peers and encodes the response context header', () => {
    const client = generateClientKeyPair()
    // The vendor pair exposes only finish(); create a peer from Node's ECDH for the server side.
    const server = createECDH('prime256v1')
    server.generateKeys()
    const shared = client.finish(server.getPublicKey().subarray(1))
    const peerShared = server.computeSecret(client.publicKey)
    expect(shared.equals(createHash('sha256').update(peerShared).digest())).toBe(true)
    const context = newContext()
    expect(context.length).toBe(16)
    expect(parseContextHeader(contextHeader(context))?.equals(context)).toBe(true)
  })
})
