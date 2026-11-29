import { describe, expect, it } from 'vitest'
import {
  LONGCAT_MODEL_CATALOG,
  longcatModelOptions,
  parseLongcatModelList,
  parsePersistedLongcatModelEntries,
  persistedLongcatModelEntries,
} from '../../../src/host/providers/longcat/model-catalog.ts'
import { defaultLongcatSettings } from '../../../src/host/providers/longcat/token-store.ts'

describe('LongCat live listing', () => {
  it('reads the listing envelope and merges bundled capabilities by id', () => {
    const entries = parseLongcatModelList({
      object: 'list',
      data: [{ id: 'LongCat-2.5' }, { id: 'longcat-experimental' }, { id: 'LongCat-2.5' }, { id: '' }],
    })
    expect(entries).toBeDefined()
    expect(entries!.map(entry => entry.id)).toEqual(['LongCat-2.5', 'longcat-experimental'])
    expect(entries![0]!.supportsImages).toBe(true)
    expect(entries![0]!.described).toBe(true)
    // An id the bundled table does not describe keeps the conservative budget.
    expect(entries![1]!.described).toBe(false)
    expect(entries![1]!.supportsImages).toBe(false)
    expect(entries![1]!.contextWindow).toBe(128_000)
  })
  it('rejects an envelope it cannot read instead of inventing a catalog', () => {
    expect(parseLongcatModelList({ data: 'nope' })).toBeUndefined()
    expect(parseLongcatModelList(null)).toBeUndefined()
  })
})

describe('LongCat catalog snapshot codec', () => {
  it('round-trips through the production writer and reader as a pair', () => {
    const entries = parseLongcatModelList({ object: 'list', data: [{ id: 'LongCat-2.5' }, { id: 'longcat-experimental' }] })!
    const written = persistedLongcatModelEntries(entries)
    // The production writer's own output, not hand-written JSON (§5.9).
    const read = parsePersistedLongcatModelEntries(JSON.parse(JSON.stringify(written)) as unknown)
    expect(read).toEqual(entries)
  })
  it('drops an unreadable persisted document entirely', () => {
    expect(parsePersistedLongcatModelEntries({})).toBeUndefined()
    expect(parsePersistedLongcatModelEntries([])).toBeUndefined()
    expect(parsePersistedLongcatModelEntries([{ id: '' }])).toBeUndefined()
  })
})

describe('LongCat whitelist vocabulary (§5.10)', () => {
  it('never filters the bundled fallback table on a cold start', () => {
    const settings = { ...defaultLongcatSettings(), enabledModelIds: ['only-a-live-id'] }
    const bundled = longcatModelOptions(LONGCAT_MODEL_CATALOG, settings, 'bundled')
    expect(bundled.every(model => model.enabled)).toBe(true)
  })
  it('filters a live catalog, and an explicit empty selection still means all off', () => {
    const live = { ...defaultLongcatSettings(), enabledModelIds: ['LongCat-2.5'] }
    const options = longcatModelOptions(LONGCAT_MODEL_CATALOG, live, 'live')
    expect(options.filter(model => model.enabled).map(model => model.id)).toEqual(['LongCat-2.5'])
    for (const source of ['live', 'bundled'] as const) {
      const allOff = longcatModelOptions(LONGCAT_MODEL_CATALOG, { ...defaultLongcatSettings(), enabledModelIds: [] }, source)
      if (source === 'live') expect(allOff.every(model => !model.enabled)).toBe(true)
    }
  })
})

