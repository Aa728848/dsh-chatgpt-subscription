import { describe, expect, it } from 'vitest'
import {
  convergeCopilotSelection,
  parseCopilotModelsListing,
  parsePersistedCopilotModelEntries,
  persistedCopilotModelRecord,
  resolveCopilotModel,
} from '../../../src/host/providers/copilot/model-catalog.ts'

const LISTING = {
  data: [
    {
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      capabilities: {
        limits: { max_context_window_tokens: 400_000, max_output_tokens: 32_768, vision: { supported: true } },
        supports: { tool_calls: true, reasoning_effort: true },
      },
    },
    { id: 'claude-sonnet-5', capabilities: { limits: { max_prompt_tokens: 200_000 } } },
    { id: '', name: 'no id' },
  ],
}

describe('Copilot catalog', () => {
  it('reads the live listing and defaults only what it does not state', () => {
    const models = parseCopilotModelsListing(LISTING)
    expect(models).toHaveLength(2)
    expect(models[0]).toMatchObject({
      id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', contextWindow: 400_000, maxOutputTokens: 32_768,
      supportsTools: true, supportsImages: true, vendor: 'openai',
    })
    expect(models[0].reasoningEfforts).toEqual(['low', 'medium', 'high'])
    // Nothing stated: conservative constants, and no invented reasoning support.
    expect(models[1]).toMatchObject({ id: 'claude-sonnet-5', contextWindow: 200_000, supportsTools: false, supportsImages: false })
    expect(models[1].reasoningEfforts).toEqual([])
  })

  it('exposes all five Claude 5.6 efforts and keeps the older three-level fallback elsewhere', () => {
    const models = parseCopilotModelsListing({ data: [
      { id: 'claude-opus-5-6', capabilities: { supports: { reasoning_effort: true } } },
      { id: 'claude-sonnet-5-6' },
      { id: 'claude-opus-5-6-fast', capabilities: { supports: { reasoning_effort: true } } },
      { id: 'claude-opus-5-6-disabled', capabilities: { supports: { reasoning_effort: false } } },
    ] })
    for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
      expect(models.find(model => model.id === id)?.reasoningEfforts, id).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    }
    expect(models.find(model => model.id === 'claude-opus-5-6-fast')?.reasoningEfforts).toEqual(['low', 'medium', 'high'])
    // An explicit negative from the endpoint is still authoritative.
    expect(models.find(model => model.id === 'claude-opus-5-6-disabled')?.reasoningEfforts).toEqual([])
  })

  it('keeps xhigh and max in snapshots while dropping unknown effort labels', () => {
    const restored = parsePersistedCopilotModelEntries({ models: [{
      id: 'claude-opus-5-6', contextWindow: 1_000_000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'bogus'],
    }] })
    expect(restored[0]?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('round-trips the snapshot through the production writer', () => {
    const models = parseCopilotModelsListing(LISTING)
    const persisted = { version: 1, models: models.map(model => persistedCopilotModelRecord(model, 1_700_000_000_000)), savedAt: 1_700_000_000_000 }
    const restored = parsePersistedCopilotModelEntries(JSON.parse(JSON.stringify(persisted)))
    expect(restored).toEqual(models)
  })

  it('drops a half-written snapshot row instead of defaulting it', () => {
    const restored = parsePersistedCopilotModelEntries({ models: [{ id: 'ok', contextWindow: 1000 }, { id: 'no-window' }, { contextWindow: 9 }] })
    expect(restored.map(model => model.id)).toEqual(['ok'])
  })

  it('filters only a live catalog, and honours an explicit empty selection everywhere', () => {
    const models = parseCopilotModelsListing(LISTING)
    expect(convergeCopilotSelection(models, null, 'live').map(m => m.id)).toEqual(['gpt-5.6-sol', 'claude-sonnet-5'])
    expect(convergeCopilotSelection(models, ['gpt-5.6-sol'], 'live').map(m => m.id)).toEqual(['gpt-5.6-sol'])
    // A snapshot speaks an older vocabulary: it is shown unfiltered.
    expect(convergeCopilotSelection(models, ['gpt-5.6-sol'], 'snapshot').map(m => m.id)).toEqual(['gpt-5.6-sol', 'claude-sonnet-5'])
    expect(convergeCopilotSelection(models, [], 'live')).toEqual([])
    expect(convergeCopilotSelection(models, [], 'snapshot')).toEqual([])
  })

  it('resolves an unknown id conservatively', () => {
    expect(resolveCopilotModel('gpt-5.6-sol', parseCopilotModelsListing(LISTING)).contextWindow).toBe(400_000)
    const unknown = resolveCopilotModel('mystery-model', [])
    expect(unknown).toMatchObject({ id: 'mystery-model', contextWindow: 128_000, supportsTools: true, supportsImages: false, reasoningEfforts: [] })
  })
})
