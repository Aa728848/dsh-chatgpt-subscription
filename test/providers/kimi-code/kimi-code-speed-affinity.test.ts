import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KimiSpeedAffinity } from '../../../src/host/providers/kimi-code/speed-affinity.ts'

const base = {
  accountId: 'account-one', region: 'mainland-cn', endpoint: 'https://example.invalid/chat',
  model: 'k3.1-pro', original: 'dsh-source', auxiliary: false, fresh: true,
}

function train(affinity: KimiSpeedAffinity, original = base.original, ms = 5000) {
  const source = affinity.select({ ...base, original, fresh: false })!
  for (let i = 0; i < 3; i++) source.record!(500, ms)
}

afterEach(() => vi.restoreAllMocks())

describe('KimiSpeedAffinity', () => {
  it('requires three usable samples, keeps previous choices and retires a declining candidate', () => {
    const affinity = new KimiSpeedAffinity(() => true)
    const source = affinity.select(base)!
    const newKey = (id: string) => affinity.select({ ...base, original: 'dsh-' + id })!.key
    for (const [tokens, ms] of [[256, 0], [512, 990], [10, 1050], [NaN, 1000], [4000, 2000], [320, Infinity]] as const) {
      source.record!(tokens, ms)
    }
    source.record!(500, 5000)
    source.record!(500, 5000)
    expect(newKey('early')).toBe('dsh-early')
    source.record!(500, 5000)
    expect(newKey('early')).toBe('dsh-early')
    expect(newKey('fast')).toBe(base.original)
    const fast = affinity.select({ ...base, original: 'dsh-fast', fresh: false })!
    fast.record!(500, 12000)
    expect(newKey('still')).toBe(base.original)
    fast.record!(500, 12000)
    expect(newKey('after')).toBe('dsh-after')
    expect(newKey('fast')).toBe(base.original)
  })

  it('retains the fastest median across idle time without crossing account, region, endpoint or model', () => {
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const affinity = new KimiSpeedAffinity(() => true)
    train(affinity)
    train(affinity, 'dsh-other', 7000)
    const input = { ...base, original: 'dsh-new' }
    expect(affinity.select(input)?.key).toBe(base.original)
    for (const patch of [{ accountId: 'two' }, { region: 'global' }, { endpoint: 'https://other.invalid/chat' }]) {
      expect(affinity.select({ ...input, ...patch })?.key).toBe(input.original)
    }
    expect(affinity.select({ ...input, model: 'k3.1-pro-highspeed' })).toBeUndefined()
    expect(affinity.select({ ...input, accountId: undefined })).toBeUndefined()
    expect(affinity.select({ ...input, original: undefined })).toBeUndefined()
    expect(affinity.select({ ...input, original: 'dsh-existing', fresh: false })?.key).toBe('dsh-existing')
    expect(affinity.select({ ...input, original: 'dsh-aux', auxiliary: true })).toBeUndefined()
    expect(affinity.select({ ...input, auxiliary: true })?.record).toBeUndefined()
    now += 3600000
    expect(affinity.select({ ...input, original: 'dsh-late' })?.key).toBe(base.original)
    expect(affinity.select({ ...input, auxiliary: true })?.key).toBe(base.original)
  })

  it('reuses a fast key after a month offline and rechecks it using normal replies', () => {
    let now = 1000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const filename = path.join(os.tmpdir(), `kimi-memory-${randomUUID()}.json`)
    const open = () => new KimiSpeedAffinity(() => true, filename)
    const before = open()
    train(before)
    before.flush()
    const after = open()
    try {
      now += 30 * 24 * 60 * 60_000
      train(after, 'dsh-backup', 7000)
      const next = { ...base, original: 'dsh-today' }
      const route = after.select(next)!
      expect(route.key).toBe(base.original)
      route.record!(500, 12000)
      expect(after.select({ ...base, original: 'dsh-once' })?.key).toBe(base.original)
      route.record!(500, 12000)
      expect(after.select({ ...base, original: 'dsh-twice' })?.key).toBe('dsh-backup')
      expect(after.select({ ...next, fresh: false })?.key).toBe(base.original)
    } finally {
      after.flush()
      unlinkSync(filename)
    }
  })

  it('persists choices privately across reloads, and disabling bypasses existing pins and late samples', () => {
    const filename = path.join(os.tmpdir(), `kimi-speed-${randomUUID()}.json`)
    let enabled = true
    const open = () => new KimiSpeedAffinity(() => enabled, filename)
    const before = open()
    train(before)
    const input = { ...base, original: 'dsh-next' }
    expect(before.select(input)?.key).toBe(base.original)
    before.flush()
    try {
      const after = open()
      const pin = after.select({ ...input, fresh: false })!
      expect(pin.key).toBe(base.original)
      enabled = false
      expect(after.select(input)).toBeUndefined()
      pin.record!(500, 15000)
      pin.record!(500, 15000)
      enabled = true
      expect(after.select({ ...input, original: 'dsh-again' })?.key).toBe(base.original)
      after.flush()
    } finally {
      unlinkSync(filename)
    }
    expect(new KimiSpeedAffinity(() => { throw new Error('offline') }).select(base)).toBeUndefined()
  })
})
