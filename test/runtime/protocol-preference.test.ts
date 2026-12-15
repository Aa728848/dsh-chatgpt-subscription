import { describe, expect, it } from 'vitest'
import {
  isAccountProtocolMode,
  isProtocolMode,
  lockedProtocolMessage,
  mergeAccountProtocolOverrides,
  parseAccountProtocolOverrides,
  parseProtocolMode,
  resolveProtocol,
} from '../../src/shared/protocol-preference.ts'

type P = 'chat' | 'responses' | 'messages'
const SUPPORTED = ['chat', 'responses', 'messages'] as const

describe('protocol preference resolution', () => {
  it('keeps auto on the model protocol and only concrete choices strict', () => {
    expect(resolveProtocol('chat', 'auto')).toEqual({ protocol: 'chat', strict: false, source: 'model' })
    expect(resolveProtocol('chat', undefined)).toEqual({ protocol: 'chat', strict: false, source: 'model' })
    expect(resolveProtocol('chat', 'responses')).toEqual({ protocol: 'responses', strict: true, source: 'line' })
    expect(resolveProtocol('chat', 'auto', 'messages')).toEqual({ protocol: 'messages', strict: true, source: 'account' })
    expect(resolveProtocol('chat', 'messages', 'inherit')).toEqual({ protocol: 'messages', strict: true, source: 'line' })
  })

  it('lets an account auto override a manually locked line back to automatic routing', () => {
    expect(resolveProtocol('responses', 'messages', 'auto')).toEqual({ protocol: 'responses', strict: false, source: 'account' })
    expect(resolveProtocol('responses', 'messages', 'chat')).toEqual({ protocol: 'chat', strict: true, source: 'account' })
    expect(resolveProtocol('responses', 'messages', 'inherit')).toEqual({ protocol: 'messages', strict: true, source: 'line' })
    expect(resolveProtocol('responses', 'auto', 'inherit')).toEqual({ protocol: 'responses', strict: false, source: 'model' })
  })

  it('validates modes against the protocols this line implements', () => {
    expect(isProtocolMode('auto', SUPPORTED)).toBe(true)
    expect(isProtocolMode('responses', SUPPORTED)).toBe(true)
    expect(isProtocolMode('inherit', SUPPORTED)).toBe(false)
    expect(isProtocolMode('gemini', SUPPORTED)).toBe(false)
    expect(isProtocolMode(null, SUPPORTED)).toBe(false)
    expect(isAccountProtocolMode('inherit', SUPPORTED)).toBe(true)
    expect(isAccountProtocolMode('auto', SUPPORTED)).toBe(true)
    expect(isAccountProtocolMode('messages', SUPPORTED)).toBe(true)
    expect(isAccountProtocolMode('gemini', SUPPORTED)).toBe(false)
    expect(parseProtocolMode('bogus', SUPPORTED)).toBeUndefined()
    expect(parseProtocolMode('chat', SUPPORTED)).toBe('chat')
  })

  it('parses persisted overrides defensively and can restrict them to live accounts', () => {
    expect(parseAccountProtocolOverrides(null, SUPPORTED)).toEqual({})
    expect(parseAccountProtocolOverrides(['chat'], SUPPORTED)).toEqual({})
    const parsed = parseAccountProtocolOverrides({ a: 'chat', b: 'inherit', c: 'auto', d: 'gemini', e: 7 }, SUPPORTED, id => id !== 'c')
    expect(parsed).toEqual({ a: 'chat', b: 'inherit' })
  })

  it('merges account patches without dropping untouched explicit overrides', () => {
    const current = { a: 'chat' as const, b: 'inherit' as const }
    const merged = mergeAccountProtocolOverrides(current, { a: 'auto' as const, c: 'messages' as const }, SUPPORTED)
    expect(merged).toEqual({ a: 'auto', b: 'inherit', c: 'messages' })
    expect(current).toEqual({ a: 'chat', b: 'inherit' })
  })

  it('names the manually selected protocol and upstream status in lock errors without leaking detail beyond the bound', () => {
    const message = lockedProtocolMessage('anthropic-messages', 404, 'Route Not Found ' + 'x'.repeat(800))
    expect(message).toContain('anthropic-messages')
    expect(message).toContain('upstream 404')
    expect(message).toContain('not changed automatically')
    expect(message.length).toBeLessThan(600)
  })
})
