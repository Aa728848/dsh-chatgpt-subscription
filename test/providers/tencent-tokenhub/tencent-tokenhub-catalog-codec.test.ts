import { describe, expect, it } from 'vitest'
import {
  TOKENHUB_MODEL_CATALOG,
  catalogFromSnapshot,
  defaultVisibleModelIds,
  parseTokenHubCatalogSnapshot,
  resolveTokenHubModel,
  serializeTokenHubCatalogSnapshot,
  snapshotFromCatalog,
} from '../../../src/host/providers/tencent-tokenhub/model-catalog.ts'

describe('TokenHub plan catalog', () => {
  it('splits the two deployments the way the plan pages do', () => {
    const cn = defaultVisibleModelIds('cn')
    const intl = defaultVisibleModelIds('intl')
    // 中国站套餐多列出 tc-code-latest / hy3 / glm-5.4 / kimi-k2.6
    expect(cn).toContain('tc-code-latest')
    expect(cn).toContain('glm-5.4')
    expect(cn).toContain('kimi-k2.6')
    expect(intl).not.toContain('tc-code-latest')
    expect(intl).not.toContain('glm-5.4')
    expect(intl).toContain('glm-5.3')
    expect(intl.length).toBeLessThan(cn.length)
  })
  it('offers the original direct 1214 alias without inventing plan-level image support', () => {
    const entry = resolveTokenHubModel('deepseek/deepseek-flash')
    expect(entry).toMatchObject({ id: 'deepseek/deepseek-flash', supportsImages: false, defaultContextWindow: 1_000_000, maxOutputTokens: 131_072 })
    expect(defaultVisibleModelIds('cn')).toContain('deepseek/deepseek-flash')
    expect(defaultVisibleModelIds('intl')).toContain('deepseek/deepseek-flash')
    expect(defaultVisibleModelIds('cn')).toContain('deepseek-v4.1-flash-1017')
  })
  it('declares image input only on the model whose upstream docs declare it', () => {
    expect(TOKENHUB_MODEL_CATALOG.filter(model => model.supportsImages).map(model => model.id)).toEqual(['minimax-m4'])
    const m4 = TOKENHUB_MODEL_CATALOG.find(model => model.id === 'minimax-m4')!
    expect(m4.defaultContextWindow).toBe(1_000_000)
    expect(m4.maxOutputTokens).toBe(524_288)
    expect(m4.description).toContain('512K')
  })
})

describe('TokenHub catalog snapshot codec', () => {
  it('round-trips through the production writer and reader as a pair', () => {
    const snapshot = snapshotFromCatalog(1_700_000_000_000, 'intl')
    const restored = parseTokenHubCatalogSnapshot(serializeTokenHubCatalogSnapshot(snapshot))
    expect(restored).toEqual(snapshot)
    expect(restored?.deployment).toBe('intl')
  })
  it('rejects a document this version cannot read instead of guessing', () => {
    expect(parseTokenHubCatalogSnapshot('')).toBeNull()
    expect(parseTokenHubCatalogSnapshot('not json')).toBeNull()
    expect(parseTokenHubCatalogSnapshot(JSON.stringify({ version: 999, capturedAt: 1, deployment: 'cn', models: [] }))).toBeNull()
    expect(parseTokenHubCatalogSnapshot(JSON.stringify({ version: 1, capturedAt: 1, deployment: 'moon', models: [] }))).toBeNull()
    const broken = JSON.parse(serializeTokenHubCatalogSnapshot(snapshotFromCatalog(1, 'cn'))) as { models: Array<Record<string, unknown>> }
    broken.models[0]!.contextWindow = -1
    expect(parseTokenHubCatalogSnapshot(JSON.stringify(broken))).toBeNull()
  })
  it('lets a snapshot refresh a known model and never add an unknown one', () => {
    const snapshot = snapshotFromCatalog(1, 'cn')
    const widened = {
      ...snapshot,
      models: [
        { id: 'glm-5.3', name: 'GLM 5.3', supportsImages: false, contextWindow: 512_000, maxOutputTokens: 64_000 },
        { id: 'gone-model', name: 'Gone', supportsImages: false, contextWindow: 1_000, maxOutputTokens: 1_000 },
      ],
    }
    const entries = catalogFromSnapshot(widened)
    expect(entries?.map(entry => entry.id)).toEqual(['glm-5.3'])
    expect(entries?.[0]?.defaultContextWindow).toBe(512_000)
  })
})