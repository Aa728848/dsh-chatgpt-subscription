import { describe, expect, it } from 'vitest'
import {
  ARK_CATALOG_SNAPSHOT_VERSION,
  ARK_MODEL_CATALOG,
  catalogFromSnapshot,
  catalogModelOptions,
  parseArkCatalogSnapshot,
  serializeArkCatalogSnapshot,
  snapshotFromCatalog,
} from '../../../src/host/providers/volcengine-ark/model-catalog.ts'

describe('Ark catalog snapshot codec', () => {
  it('round-trips through the production writer and reader as a pair', () => {
    const written = serializeArkCatalogSnapshot(snapshotFromCatalog(1_700_000_000_000, ['kimi-k3', 'not-a-plan-model']))
    const read = parseArkCatalogSnapshot(written)
    expect(read).not.toBeNull()
    expect(read).toEqual({
      version: ARK_CATALOG_SNAPSHOT_VERSION,
      capturedAt: 1_700_000_000_000,
      // Acknowledged ids are narrowed to the bundled table by the same codec.
      acknowledgedIds: ['kimi-k3'],
      models: ARK_MODEL_CATALOG.map(model => ({
        id: model.id,
        name: model.name,
        supportsImages: model.supportsImages,
        contextWindow: model.defaultContextWindow,
        maxOutputTokens: model.maxOutputTokens,
      })),
    })
    expect(serializeArkCatalogSnapshot(read!)).toBe(written)
  })
  it('refuses every shape its writer cannot emit', () => {
    const good = JSON.parse(serializeArkCatalogSnapshot(snapshotFromCatalog(1))) as Record<string, unknown>
    expect(parseArkCatalogSnapshot('')).toBeNull()
    expect(parseArkCatalogSnapshot('not json')).toBeNull()
    expect(parseArkCatalogSnapshot(JSON.stringify({ ...good, version: 99 }))).toBeNull()
    expect(parseArkCatalogSnapshot(JSON.stringify({ ...good, capturedAt: 'soon' }))).toBeNull()
    expect(parseArkCatalogSnapshot(JSON.stringify({ ...good, models: [{ id: 'kimi-k3' }] }))).toBeNull()
    expect(parseArkCatalogSnapshot(JSON.stringify({ ...good, acknowledgedIds: [1] }))).toBeNull()
  })
  it('never adds a model the bundled table has dropped', () => {
    const snapshot = snapshotFromCatalog(1)
    const trimmed = { ...snapshot, models: snapshot.models.map(model => model.id === 'minimax-m3' ? { ...model, id: 'retired-model' } : model) }
    const entries = catalogFromSnapshot(trimmed)
    expect(entries).not.toBeNull()
    expect(entries?.map(entry => entry.id)).not.toContain('retired-model')
    expect(entries).toHaveLength(ARK_MODEL_CATALOG.length - 1)
  })
  it('keeps the fallback table unfiltered when the selection is explicitly empty', () => {
    // The user's checked list and the bundled table share one id vocabulary here, so
    // the cold start can never be emptied by a filter: the rows survive, unchecked.
    const options = catalogModelOptions({ enabledModelIds: [] })
    expect(options).toHaveLength(ARK_MODEL_CATALOG.length)
    expect(options.every(option => option.enabled === false)).toBe(true)
  })
})
