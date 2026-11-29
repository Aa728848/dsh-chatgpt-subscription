import { describe, expect, it } from 'vitest'
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  XIAOMI_MIMO_MODEL_CATALOG,
  catalogModelOptions,
  resolveXiaomiMimoModel,
} from '../../../src/host/providers/xiaomi-mimo/model-catalog.ts'
import { xiaomiMimoEndpoints } from '../../../src/host/providers/xiaomi-mimo/types.ts'

describe('Xiaomi MiMo Token Plan catalog and region hosts', () => {
  it('ships the two models every region lists, with the documented window and output ceiling', () => {
    expect(XIAOMI_MIMO_MODEL_CATALOG.map(entry => entry.id)).toEqual(['mimo-v2.6-pro', 'mimo-v2.6-flash'])
    for (const entry of XIAOMI_MIMO_MODEL_CATALOG) {
      expect(entry.defaultContextWindow).toBe(1_048_576)
      expect(entry.maxOutputTokens).toBe(131_072)
      expect(entry.supportsImages).toBe(true)
    }
  })

  it('declares no reasoning ladder and no explicit-cache support, because neither is published', () => {
    for (const entry of XIAOMI_MIMO_MODEL_CATALOG) {
      expect(entry.reasoningEfforts).toEqual([])
      expect(entry.supportsExplicitCache).toBe(false)
      expect(entry.supportsCoTSummary).toBe(false)
    }
  })

  it('resolves an unknown model to a placeholder instead of dropping it', () => {
    const entry = resolveXiaomiMimoModel('mimo-v9-experimental')
    expect(entry.id).toBe('mimo-v9-experimental')
    expect(entry.defaultContextWindow).toBe(1_048_576)
  })

  it('keeps the shipped default and an explicit all-off selection apart', () => {
    expect(catalogModelOptions(defaultSettings()).every(model => model.enabled)).toBe(true)
    expect(DEFAULT_VISIBLE_MODEL_IDS).toHaveLength(2)
    expect(catalogModelOptions({ enabledModelIds: [] }).some(model => model.enabled)).toBe(false)
    expect(catalogModelOptions({ enabledModelIds: null }).every(model => model.enabled)).toBe(true)
    const overridden = catalogModelOptions({ contextWindowOverrides: { 'mimo-v2.6-pro': 262_144 } })
    expect(overridden.find(model => model.id === 'mimo-v2.6-pro')?.contextWindow).toBe(262_144)
  })

  it('derives one host per region and keeps pay-as-you-go out of the line', () => {
    expect(xiaomiMimoEndpoints('cn').baseUrl).toBe('https://token-plan-cn.xiaomimimo.com/v1')
    expect(xiaomiMimoEndpoints('sgp').chatUrl).toBe('https://token-plan-sgp.xiaomimimo.com/v1/chat/completions')
    expect(xiaomiMimoEndpoints('ams').modelsUrl).toBe('https://token-plan-ams.xiaomimimo.com/v1/models')
    expect(xiaomiMimoEndpoints('cn').anthropicUrl).toBe('https://token-plan-cn.xiaomimimo.com/anthropic')
    for (const region of ['cn', 'sgp', 'ams'] as const) {
      expect(xiaomiMimoEndpoints(region).baseUrl).not.toContain('api.xiaomimimo.com')
    }
  })
})

function defaultSettings() {
  return { enabledModelIds: null as readonly string[] | null, contextWindowOverrides: {} as Readonly<Record<string, number>> }
}
