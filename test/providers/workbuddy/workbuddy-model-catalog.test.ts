import { describe, expect, it } from 'vitest'
import {
  FALLBACK_MODELS,
  modelsForRegion,
  resolveWorkBuddyModel,
} from '../../../src/host/providers/workbuddy/model-catalog.ts'

describe('WorkBuddy model catalog', () => {
  it('serves the CN MiniMax M4 row with the capabilities /v3/config declares', () => {
    const m4 = resolveWorkBuddyModel('minimax-m4')
    expect(m4).toMatchObject({
      id: 'minimax-m4',
      name: 'MiniMax-M4',
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      maxTokens: 128_000,
      supportsImage: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'high',
      canDisableThinking: false,
    })
    expect(m4.regions).toEqual(['cn'])
    expect(m4.credits).toEqual({ cn: '0.35' })
    expect(FALLBACK_MODELS.filter((model) => model.id === 'minimax-m4')).toHaveLength(1)
  })

  it('does not offer the CN-only row to the international backend', () => {
    expect(modelsForRegion('cn').some((model) => model.id === 'minimax-m4')).toBe(true)
    expect(modelsForRegion('intl').some((model) => model.id === 'minimax-m4')).toBe(false)
  })

  it('serves the CN K3.2 Flash row with the live configuration facts', () => {
    const flash = resolveWorkBuddyModel('kimi-k3.2-flash')
    expect(flash).toMatchObject({
      id: 'kimi-k3.2-flash',
      name: 'Kimi-K3.2-Flash',
      contextWindow: 1_000_000,
      maxContextWindow: 1_000_000,
      maxTokens: 128_000,
      regions: ['cn'],
      credits: { cn: '0.10' },
      supportsImage: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'high',
      canDisableThinking: false,
    })
    expect(FALLBACK_MODELS.filter((model) => model.id === 'kimi-k3.2-flash')).toHaveLength(1)
    expect(modelsForRegion('cn').some((model) => model.id === 'kimi-k3.2-flash')).toBe(true)
    expect(modelsForRegion('intl').some((model) => model.id === 'kimi-k3.2-flash')).toBe(false)
  })

  it('serves both CN Hy4.1 flash rows with the live configuration facts', () => {
    for (const [id, credits] of [['hy4.1-flash', '0.00'], ['hy4.1-flash-paid', '0.03']] as const) {
      const model = resolveWorkBuddyModel(id)
      expect(model).toMatchObject({
        id,
        name: 'Hy4.1 flash',
        contextWindow: 300_000,
        maxContextWindow: 1_000_000,
        maxTokens: 64_000,
        regions: ['cn'],
        credits: { cn: credits },
        supportsImage: true,
        reasoningEfforts: ['high'],
        defaultReasoningEffort: 'high',
        canDisableThinking: false,
      })
      expect(FALLBACK_MODELS.filter((entry) => entry.id === id)).toHaveLength(1)
      expect(modelsForRegion('cn').some((entry) => entry.id === id)).toBe(true)
      expect(modelsForRegion('intl').some((entry) => entry.id === id)).toBe(false)
    }
  })
})
