import { describe, expect, it } from 'vitest'
import { parseGrokQuota, parseGrokWebQuotaPayload } from '../../../src/host/providers/grok/quota.ts'

function frame(payload: number[]): Uint8Array {
  const length = payload.length
  return new Uint8Array([0, (length >> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255, ...payload])
}
function varint(value: number): number[] {
  const bytes: number[] = []
  let n = value
  while (n >= 0x80) { bytes.push((n & 0x7f) | 0x80); n = Math.floor(n / 128) }
  bytes.push(n)
  return bytes
}

describe('Grok web quota', () => {
  it('parses the gRPC-web fixed32 percentage and current-period reset', () => {
    const reset = 1_900_000_000
    const period = [0x08, ...varint(reset)]
    const percent = [0x0d, 0, 0, 0x2a, 0x42]
    const usage = [0x2a, ...varint(period.length), ...period]
    const inner = [...percent, ...usage]
    const payload = [0x0a, ...varint(inner.length), ...inner]
    expect(parseGrokWebQuotaPayload(frame(payload), 1_800_000_000_000)).toMatchObject({ usedPercent: 42.5, resetsAt: reset * 1000 })
  })
  it('keeps a missing gRPC percentage unknown', () => {
    expect(parseGrokWebQuotaPayload(frame([0x0a, 0x02, 0x08, 0x00]))).toBeNull()
  })
  it('does not turn an absent CLI-proxy percent into zero', () => {
    expect(parseGrokQuota({ config: { currentPeriod: { end: '2026-12-07T00:00:00Z' } } })).toBeNull()
  })
})
