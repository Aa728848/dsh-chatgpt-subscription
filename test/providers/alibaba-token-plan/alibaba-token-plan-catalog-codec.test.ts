import { describe, expect, it } from 'vitest'
import {
  ATP_CATALOG_SNAPSHOT_VERSION,
  ATP_MODEL_CATALOG,
  catalogFromSnapshot,
  catalogModelOptions,
  parseAtpCatalogSnapshot,
  serializeAtpCatalogSnapshot,
  snapshotFromCatalog,
} from '../../../src/host/providers/alibaba-token-plan/model-catalog.ts'

describe('Atp catalog snapshot codec', () => {
  it('round-trips through the production writer and reader as a pair', () => {
    const written = serializeAtpCatalogSnapshot(snapshotFromCatalog(1_700_000_000_000, ['qwen3.8-flash', 'not-a-deployment-model']))
    const read = parseAtpCatalogSnapshot(written)
    expect(read).not.toBeNull()
    expect(read).toEqual({
      version: ATP_CATALOG_SNAPSHOT_VERSION,
      capturedAt: 1_700_000_000_000,
      // Acknowledged ids are narrowed to the bundled table by the same codec.
      acknowledgedIds: ['qwen3.8-flash'],
      models: ATP_MODEL_CATALOG.map(model => ({
        id: model.id,
        name: model.name,
        supportsImages: model.supportsImages,
        contextWindow: model.defaultContextWindow,
        maxOutputTokens: model.maxOutputTokens,
      })),
    })
    expect(serializeAtpCatalogSnapshot(read!)).toBe(written)
  })
  it('refuses every shape its writer cannot emit', () => {
    const good = JSON.parse(serializeAtpCatalogSnapshot(snapshotFromCatalog(1))) as Record<string, unknown>
    expect(parseAtpCatalogSnapshot('')).toBeNull()
    expect(parseAtpCatalogSnapshot('not json')).toBeNull()
    expect(parseAtpCatalogSnapshot(JSON.stringify({ ...good, version: 99 }))).toBeNull()
    expect(parseAtpCatalogSnapshot(JSON.stringify({ ...good, capturedAt: 'soon' }))).toBeNull()
    expect(parseAtpCatalogSnapshot(JSON.stringify({ ...good, models: [{ id: 'qwen3.8-flash' }] }))).toBeNull()
    expect(parseAtpCatalogSnapshot(JSON.stringify({ ...good, acknowledgedIds: [1] }))).toBeNull()
  })
  it('never adds a model the bundled table has dropped', () => {
    const snapshot = snapshotFromCatalog(1)
    const trimmed = { ...snapshot, models: snapshot.models.map(model => model.id === 'glm-5.2' ? { ...model, id: 'retired-model' } : model) }
    const entries = catalogFromSnapshot(trimmed)
    expect(entries).not.toBeNull()
    expect(entries?.map(entry => entry.id)).not.toContain('retired-model')
    expect(entries).toHaveLength(ATP_MODEL_CATALOG.length - 1)
  })
  it('keeps the fallback table unfiltered when the selection is explicitly empty', () => {
    // The user's checked list and the bundled table share one id vocabulary here, so
    // the cold start can never be emptied by a filter: the rows survive, unchecked.
    const options = catalogModelOptions({ enabledModelIds: [] })
    expect(options).toHaveLength(ATP_MODEL_CATALOG.length)
    expect(options.every(option => option.enabled === false)).toBe(true)
  })
  it('offers the 1214 snapshot with the vendor-documented image input and sibling budgets', () => {
    const base = ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4.1-flash')
    const current = catalogModelOptions({}).find(model => model.id === 'deepseek-v4.1-flash-1214')
    const previous = ATP_MODEL_CATALOG.find(model => model.id === 'deepseek-v4.1-flash-1017')
    expect(current).toMatchObject({ name: 'DeepSeek V4.1 Flash（1214）', supportsImages: true, enabled: true })
    expect([current?.defaultContextWindow, current?.maxOutputTokens]).toEqual([base?.defaultContextWindow, base?.maxOutputTokens])
    expect(previous?.supportsImages).toBe(true)
  })
  it('defaults to the 24 current models, keeps the retired preview resolvable, and labels team rows', () => {
    const options = catalogModelOptions({})
    expect(options.filter(option => option.enabled)).toHaveLength(24)
    expect(options.find(option => option.id === 'qwen4-max-preview')).toMatchObject({ enabled: false, deprecated: true })
    expect(options.find(option => option.id === 'kimi-k3.1-pro')).toMatchObject({ enabled: true, availability: 'team-only', supportsImages: true })
    expect(options.find(option => option.id === 'qwen4-max-preview')?.hint).toContain('旧 ID')
    expect(options.find(option => option.id === 'glm-5.4')?.hint).toContain('low/high/max')
    expect(options.find(option => option.id === 'qwen4-max')?.hint).toContain('1M')
  })
  it('still resolves a saved retired preview ID with current capabilities', () => {
    const selected = catalogModelOptions({ enabledModelIds: ['qwen4-max-preview'] }).find(option => option.id === 'qwen4-max-preview')
    expect(selected).toMatchObject({ enabled: true, supportsImages: true, maxOutputTokens: 262_144 })
    expect(selected?.reasoningEfforts).toContain('xhigh')
  })
})
