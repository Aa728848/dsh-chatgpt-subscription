import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  QIANFAN_MODEL_CATALOG,
  catalogFromSnapshot,
  catalogModelOptions,
  parseQianfanCatalogSnapshot,
  resolveQianfanModel,
  serializeQianfanCatalogSnapshot,
  snapshotFromCatalog,
} from '../../../src/host/providers/qianfan-token-plan/model-catalog.ts'

describe('qianfan token plan catalog', () => {
  it('ships every plan model selected by default', () => {
    expect(DEFAULT_VISIBLE_MODEL_IDS).toHaveLength(QIANFAN_MODEL_CATALOG.length)
    expect(catalogModelOptions({}).every(model => model.enabled)).toBe(true)
  })

  it('treats a stored empty array as an explicit all-off selection', () => {
    expect(catalogModelOptions({ enabledModelIds: [] })).toHaveLength(QIANFAN_MODEL_CATALOG.length)
    expect(catalogModelOptions({ enabledModelIds: [] }).some(model => model.enabled)).toBe(false)
  })

  it('ships the 1214 and 1017 snapshots with the same budget and image support as the undated id', () => {
    const flash = resolveQianfanModel('deepseek-v4.1-flash')
    for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017']) {
      const snapshot = resolveQianfanModel(id)
      expect(snapshot.id).toBe(id)
      expect(snapshot.defaultContextWindow).toBe(flash.defaultContextWindow)
      expect(snapshot.maxOutputTokens).toBe(flash.maxOutputTokens)
      expect([flash.supportsImages, snapshot.supportsImages]).toEqual([true, true])
      expect(catalogModelOptions({}).find(model => model.id === id)?.hint).toContain('图像')
    }
    for (const id of ['deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash', 'deepseek-v4-flash-0731']) {
      expect(resolveQianfanModel(id).supportsImages, id).toBe(false)
    }
  })

  it('falls back to a conservative text-only entry for an unknown model', () => {
    const entry = resolveQianfanModel('not-a-plan-model')
    expect(entry.supportsImages).toBe(false)
    expect(entry.defaultContextWindow).toBeGreaterThan(0)
  })

  it('round-trips through the production writer and the production reader', () => {
    const snapshot = snapshotFromCatalog(1_700_000_000_000)
    const parsed = parseQianfanCatalogSnapshot(serializeQianfanCatalogSnapshot(snapshot))
    expect(parsed).not.toBeNull()
    expect(parsed!.models.map(model => model.id)).toEqual(QIANFAN_MODEL_CATALOG.map(model => model.id))
    const rehydrated = catalogFromSnapshot(parsed)
    expect(rehydrated).not.toBeNull()
    expect(rehydrated!.map(model => model.id)).toEqual(QIANFAN_MODEL_CATALOG.map(model => model.id))
  })

  it('rejects a document the reader did not write', () => {
    expect(parseQianfanCatalogSnapshot('')).toBeNull()
    expect(parseQianfanCatalogSnapshot('{')).toBeNull()
    expect(parseQianfanCatalogSnapshot(JSON.stringify({ version: 99, capturedAt: 1, models: [] }))).toBeNull()
  })

  it('never lets a snapshot add a model the bundled table dropped', () => {
    const snapshot = snapshotFromCatalog(1)
    const withGhost = { ...snapshot, models: [...snapshot.models, { id: 'ghost-model', name: 'Ghost', supportsImages: false, contextWindow: 1000, maxOutputTokens: 100 }] }
    const rehydrated = catalogFromSnapshot(parseQianfanCatalogSnapshot(serializeQianfanCatalogSnapshot(withGhost)))
    expect(rehydrated!.some(model => model.id === 'ghost-model')).toBe(false)
  })
})
