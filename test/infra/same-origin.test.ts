/**
 * The desktop shell forwards mutations without `origin`, so a loopback `Host`
 * may omit it; a stated origin must still match exactly. Cross-site shapes
 * remain rejected.
 */

import { describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { isSameOriginMutation } from '../../src/host/common/same-origin.ts'

/** Minimal request stub: the policy reads only these two headers. */
function request(headers: Record<string, string | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('isSameOriginMutation', () => {
  it('accepts a stated origin that matches the addressed authority', () => {
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'http://127.0.0.1:19387' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: 'example.test', origin: 'https://example.test' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: 'EXAMPLE.test', origin: 'https://example.test' }))).toBe(true)
  })

  it('compares the authority exactly, default port included', () => {
    // A URL parser drops a default port from `origin`; a Host header keeps it, so the
    // two differ. Browsers omit it from both on real requests.
    expect(isSameOriginMutation(request({ host: 'example.test:443', origin: 'https://example.test:443' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: 'example.test:443', origin: 'https://example.test' }))).toBe(false)
  })

  it('rejects a stated foreign origin', () => {
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'https://evil.example' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'http://127.0.0.1:9999' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: 'example.test', origin: 'https://evil-example.test' }))).toBe(false)
  })

  it('rejects a stated origin that is not an HTTP origin', () => {
    // `dsh-app://app` is not an HTTP origin the Host can compare, so it is not
    // accepted when stated.
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'dsh-app://app' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'file:///tmp/x' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: 'not a url' }))).toBe(false)
  })

  it('accepts a missing origin on a loopback authority', () => {
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: 'localhost:19387' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: 'localhost' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: '[::1]:19387' }))).toBe(true)
    expect(isSameOriginMutation(request({ host: '127.0.0.1' }))).toBe(true)
  })

  it('rejects a missing origin on a non-loopback authority', () => {
    // An exposed Host keeps the strict rule: only a stated, matching origin may mutate.
    expect(isSameOriginMutation(request({ host: '192.168.1.5:19387' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '0.0.0.0:19387' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: 'example.test' }))).toBe(false)
  })

  it('rejects a request with no host at all', () => {
    expect(isSameOriginMutation(request({ origin: 'http://127.0.0.1:19387' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '', origin: '' }))).toBe(false)
    expect(isSameOriginMutation(request({ host: '127.0.0.1:19387', origin: '' }))).toBe(true)
  })
})