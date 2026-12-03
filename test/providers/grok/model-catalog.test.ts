import { describe, expect, it } from 'vitest'
import { GROK_MODEL_CATALOG, grokModelOptions, parseGrokModelList, parsePersistedGrokModelEntries, persistedGrokModelEntries } from '../../../src/host/providers/grok/model-catalog.ts'

describe('Grok catalog', () => {
  it('round-trips through the production snapshot writer and reader', () => {
    const parsed = parsePersistedGrokModelEntries(persistedGrokModelEntries(GROK_MODEL_CATALOG))
    expect(parsed).not.toBeUndefined()
    expect(parsed?.map(model => model.id)).toEqual(GROK_MODEL_CATALOG.map(model => model.id))
    expect(parsed?.[0]).toMatchObject({ id: 'grok-4.7', apiBackend: 'responses', contextWindow: 500_000, maxOutputTokens: 128_000, supportsImages: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'] })
  })
  it('never filters the bundled fallback through a live whitelist', () => {
    const settings = { enabledModelIds: ['a-model-that-is-not-bundled'], contextWindowOverrides: {} }
    expect(grokModelOptions(GROK_MODEL_CATALOG, settings, 'bundled').every(model => model.enabled)).toBe(true)
    expect(grokModelOptions(GROK_MODEL_CATALOG, settings, 'live').some(model => model.enabled)).toBe(false)
  })
  it('merges a live listing with bundled capabilities and drops duplicates', () => {
    const entries = parseGrokModelList({ data: [{ id: 'grok-4.6' }, { id: 'grok-4.6' }, { id: 'grok-preview', context_window: 200_000 }] })
    expect(entries).toHaveLength(2)
    expect(entries?.[0]).toMatchObject({ id: 'grok-4.6', contextWindow: 500_000, described: true })
    expect(entries?.[1]).toMatchObject({ id: 'grok-preview', contextWindow: 200_000 })
  })
})
