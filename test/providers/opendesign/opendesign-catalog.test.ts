import { describe, expect, it } from 'vitest'
import { isModelServed, resolveModelInfo, resolveOutputBudget } from '../../../src/host/providers/opendesign/catalog.ts'
import { openDesignKnownModelIds, openDesignVisibleModelIds } from '../../../src/host/providers/opendesign/line.ts'
import { defaultOpenDesignModelSettings } from '../../../src/host/providers/opendesign/token-store.ts'
import { resolveModelCapabilityTier } from '../../../src/host/common/model-capability-tier.ts'
import { DEFAULT_MODELS, MODEL_CATALOG } from '../../../src/host/providers/opendesign/types.ts'

describe('resolveModelInfo', () => {
  it('carries the shipped vendor facts: window, output cap, modalities, ladder, price', () => {
    const info = resolveModelInfo('gpt-6-luna', { synced: [] })
    expect(info.displayName).toBe('GPT-6 Luna')
    expect(info.contextWindow).toBe(272_000)
    // GPT routes use the Codex-scale planning reservation, not the advertised 128k.
    expect(info.maxTokens).toBe(32_768)
    expect(info.pricing).toEqual({ input: 0.1, output: 0.5 })
    expect(info.input).toEqual(['text', 'image'])
    expect(info.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('falls back to the line default window when no source documents one', () => {
    // muse-wonder has no sibling table: the line's default applies rather than
    // an invented window, and the ladder defaults to the trio.
    const info = resolveModelInfo('muse-wonder', { synced: [] })
    expect(info.contextWindow).toBe(128_000)
    expect(info.efforts).toEqual(['low', 'medium', 'high'])
    expect(info.maxTokens).toBe(64_000)
  })

  it('lets the synced live catalog override the shipped facts', () => {
    const info = resolveModelInfo('gpt-6-luna', {
      synced: [{ id: 'gpt-6-luna', contextWindow: 272_000, efforts: ['low', 'high'], input: ['text', 'image'] }],
    })
    expect(info.contextWindow).toBe(272_000)
    expect(info.efforts).toEqual(['low', 'high'])
    expect(info.input).toEqual(['text', 'image'])
    // The shipped name is curated; a listing that says nothing keeps it.
    expect(info.displayName).toBe('GPT-6 Luna')
  })

  it('drops a shipped default when the live ladder no longer offers it', () => {
    const info = resolveModelInfo('deepseek-v4.1-flash', {
      synced: [{ id: 'deepseek-v4.1-flash', efforts: ['none', 'low', 'max'] }],
    })
    expect(info.defaultEffort).toBeUndefined()
  })

  it('adopts a model only the live catalog knows, rather than hiding it', () => {
    const info = resolveModelInfo('brand-new-model', {
      synced: [{ id: 'brand-new-model', name: 'Brand New', contextWindow: 200_000 }],
    })
    expect(info.displayName).toBe('Brand New')
    expect(info.contextWindow).toBe(200_000)
    expect(info.pricing).toBeUndefined()
  })

  it('a row with no ladder keeps the default trio rather than being called a non-reasoner', () => {
    // These three rows shipped as `reasoning: false` on the strength of an empty
    // ladder in the command-code registry. That is a statement about the SOURCE
    // (it publishes no ladder), not about the model: the cline-pass table writes
    // the same family as `reasoning: true` and wins on a conflict, and a missing
    // ladder falls through to the line's default trio.
    for (const id of ['mimo-v2.6-flash', 'mimo-v2.6-pro', 'qwen3.7-max']) {
      const info = resolveModelInfo(id, { synced: [] })
      expect(info.reasoning, id).toBe(true)
      expect(info.efforts, id).toEqual(['low', 'medium', 'high'])
    }
  })

  it('a live listing that declares no reasoning is still honoured', () => {
    // The correction above is about the shipped table's unsupported claim, never
    // about overriding what a listing actually publishes.
    const info = resolveModelInfo('mimo-v2.6-pro', { synced: [{ id: 'mimo-v2.6-pro', reasoning: false }] })
    expect(info.reasoning).toBe(false)
    expect(info.efforts).toEqual([])
  })

  it('every shipped model carries a window, a modality list and a ladder decision', () => {
    // The whole table, not the entries someone happened to try: an id missing
    // here silently reverts to a flat 128k and a generic trio (the trap the
    // command-code registry transcription documents).
    const undocumented = new Set(['minimax-m3.1-flash', 'muse-wonder'])
    for (const id of DEFAULT_MODELS) {
      const info = resolveModelInfo(id, { synced: [] })
      expect(info.input.length).toBeGreaterThan(0)
      if (undocumented.has(id)) {
        expect(info.contextWindow).toBe(128_000)
        continue
      }
      expect(info.contextWindow).toBeGreaterThan(128_000)
    }
  })

  it('keeps the rows added after the earlier price-list transcription', () => {
    // Prices are the public list's own figures (MODEL_PRICES_URL, fetched
    // 2026-12-15: 53 chat models). Window, output cap, modalities and ladder are
    // inherited from each variant's sibling row, because no source publishes
    // them per variant — the same rule `deepseek-v4-flash-vision-exp` follows.
    const expected = [
      { id: 'deepseek-v4.1-flash-eco', name: 'DeepSeek V4.1 Flash Eco', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000 },
      { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', pricing: { input: 1, output: 5 }, contextWindow: 500_000 },
      { id: 'hy4', name: 'Hunyuan H4', pricing: { input: 0.834, output: 2.501 }, contextWindow: 1_048_576 },
      { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', pricing: { input: 2, output: 10 }, contextWindow: 1_048_576 },
    ]
    for (const want of expected) {
      expect(DEFAULT_MODELS, want.id).toContain(want.id)
      const info = resolveModelInfo(want.id, { synced: [] })
      expect(info.displayName, want.id).toBe(want.name)
      expect(info.pricing, want.id).toEqual(want.pricing)
      expect(info.contextWindow, want.id).toBe(want.contextWindow)
    }
  })

  it('matches the current public price list and fills new rows from their siblings', () => {
    const additions: ReadonlyArray<{
      id: string
      pricing: { input: number; output: number }
      contextWindow: number
      maxTokens?: number
      input: readonly string[]
      efforts?: readonly string[]
    }> = [
      { id: 'claude-fable-5.2', pricing: { input: 8, output: 40 }, contextWindow: 1_000_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'claude-opus-5.6', pricing: { input: 4, output: 20 }, contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'claude-sonnet-5.6', pricing: { input: 2, output: 10 }, contextWindow: 1_000_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'deepseek-v4.1-flash-1214', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], efforts: ['none', 'low', 'high', 'max'] },
      { id: 'deepseek-v4.1-flash-eco-1214', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'], efforts: ['none', 'low', 'high', 'max'] },
      { id: 'gemini-4-carbon', pricing: { input: 4, output: 20 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', pricing: { input: 1.5, output: 7.5 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
      { id: 'gemini-4-neon', pricing: { input: 3, output: 15 }, contextWindow: 1_048_576, maxTokens: 65_536, input: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
      { id: 'glm-5.4', pricing: { input: 1.4, output: 4.4 }, contextWindow: 1_048_576, maxTokens: 128_000, input: ['text'], efforts: ['low', 'high', 'max'] },
      { id: 'gpt-6.2-astra', pricing: { input: 8, output: 40 }, contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'gpt-6.2-sol', pricing: { input: 2, output: 10 }, contextWindow: 500_000, maxTokens: 128_000, input: ['text', 'image'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'hy4-flash', pricing: { input: 0.07, output: 0.281 }, contextWindow: 1_048_576, input: ['text'], efforts: ['low', 'medium', 'high'] },
      { id: 'kimi-k3.2-flash', pricing: { input: 0.3, output: 1.2 }, contextWindow: 1_048_576, input: ['text', 'image'], efforts: ['low', 'high', 'max'] },
      { id: 'muse-ember-1.0', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_048_576, maxTokens: 524_288, input: ['text', 'image'] },
      { id: 'muse-ember-1.1', pricing: { input: 0.1, output: 0.5 }, contextWindow: 1_048_576, maxTokens: 524_288, input: ['text', 'image'] },
      { id: 'qwen4-max', pricing: { input: 1.5, output: 4.5 }, contextWindow: 1_000_000, maxTokens: 262_144, input: ['text', 'image'], efforts: ['low', 'high', 'xhigh'] },
    ]
    expect(DEFAULT_MODELS).toHaveLength(57)
    for (const want of additions) {
      expect(DEFAULT_MODELS, want.id).toContain(want.id)
      const info = resolveModelInfo(want.id, { synced: [] })
      expect(info.pricing, want.id).toEqual(want.pricing)
      expect(info.contextWindow, want.id).toBe(want.contextWindow)
      expect(info.input, want.id).toEqual(want.input)
      expect(info.efforts, want.id).toEqual(want.efforts ?? ['low', 'medium', 'high'])
      expect(MODEL_CATALOG[want.id]?.maxTokens, want.id).toBe(want.maxTokens)
    }
    expect(DEFAULT_MODELS).not.toContain('glm-5.3-flashx')
    expect(resolveModelInfo('kimi-k3.2-flash', { synced: [] }).defaultEffort).toBeUndefined()
    expect(resolveModelCapabilityTier('kimi-k3.2-flash', 'opendesign')).toBe('standard')
    expect(resolveModelCapabilityTier('kimi-k3.2-flash', 'other-line')).toBeUndefined()
    for (const [id, pricing] of Object.entries({
      'gemini-3.7-flash': { input: 1.5, output: 7.5 },
      'gemini-3.8-flash': { input: 1.5, output: 7.5 },
      'gemini-4-argon': { input: 4, output: 20 },
      'gpt-5.6-sol': { input: 5, output: 30 },
      'hy4': { input: 0.834, output: 2.501 },
    })) {
      expect(resolveModelInfo(id, { synced: [] }).pricing, id).toEqual(pricing)
    }
  })

  it('ships Eco 1214 with the dated sibling facts and a verified image input', () => {
    const id = 'deepseek-v4.1-flash-eco-1214'
    expect(DEFAULT_MODELS).toContain(id)
    const info = resolveModelInfo(id, { synced: [] })
    expect(info.displayName).toBe('DeepSeek V4.1 Flash Eco 1214')
    expect(info.pricing).toEqual({ input: 0.3, output: 1.2 })
    expect(info.contextWindow).toBe(1_000_000)
    expect(info.input).toEqual(['text', 'image'])
    expect(info.efforts).toEqual(['none', 'low', 'high', 'max'])
    expect(info.defaultEffort).toBe('high')
    expect(MODEL_CATALOG[id]?.maxTokens).toBe(384_000)
    expect(resolveModelCapabilityTier(id, 'opendesign')).toBe('standard')
    expect(resolveModelCapabilityTier(id, 'other-line')).toBeUndefined()
  })

  it('keeps verified image input when the gateway labels Eco 1214 text-only', () => {
    const info = resolveModelInfo('deepseek-v4.1-flash-eco-1214', {
      synced: [{ id: 'deepseek-v4.1-flash-eco-1214', contextWindow: 1_048_000, maxTokens: 128_000, input: ['text'] }],
    })
    expect(info.contextWindow).toBe(1_048_000)
    expect(info.input).toEqual(['text', 'image'])
  })

  it('ships MiniMax M4 with the public price and the model card limits', () => {
    expect(DEFAULT_MODELS).toContain('minimax-m4')
    const info = resolveModelInfo('minimax-m4', { synced: [] })
    expect(info.displayName).toBe('MiniMax M4')
    expect(info.pricing).toEqual({ input: 0.8, output: 3.1 })
    expect(info.contextWindow).toBe(1_000_000)
    expect(info.input).toEqual(['text'])
    expect(info.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('the user override beats every published window', () => {
    const info = resolveModelInfo('gpt-6-luna', {
      synced: [{ id: 'gpt-6-luna', contextWindow: 272_000 }],
      contextWindowOverride: 100_000,
    })
    expect(info.contextWindow).toBe(100_000)
  })

  it('never takes the output budget past half the window', () => {
    expect(resolveOutputBudget(64_000, undefined, 128_000)).toBe(64_000)
    expect(resolveOutputBudget(100_000, undefined, 128_000)).toBe(64_000)
    expect(resolveOutputBudget(undefined, 32_000, 128_000)).toBe(32_000)
  })
})

describe('isModelServed', () => {
  it('nothing measured means nothing hidden', () => {
    // `null` is "no scan ever succeeded": the absence of a fact is not a denial,
    // so a fresh install advertises the shipped table instead of an empty picker.
    expect(isModelServed('gpt-6-luna', null)).toBe(true)
    expect(isModelServed('a-model-nobody-listed', null)).toBe(true)
  })

  it('a measurement hides the ids it did not list', () => {
    expect(isModelServed('gpt-6-luna', ['gpt-6-luna', 'kimi-k3'])).toBe(true)
    expect(isModelServed('gpt-6-luna', ['kimi-k3'])).toBe(false)
    // An empty measurement is a measurement: it must not decay into "never synced".
    expect(isModelServed('gpt-6-luna', [])).toBe(false)
  })
})

describe('the visible-model rule', () => {
  it('a cold start with an explicit whitelist still lists the fallback table', () => {
    // The selection is captured against the gateway's wire ids and the shipped
    // table speaks the same vocabulary, so filtering on a cold start cannot
    // empty the picker. A regression here turns every model off after a restart.
    const settings = {
      ...defaultOpenDesignModelSettings(),
      enabledModelIds: ['gpt-6-luna'],
    }
    expect(openDesignVisibleModelIds(settings)).toEqual(['gpt-6-luna'])
  })

  it('unset means every known model, including ones a sync adds later', () => {
    const settings = defaultOpenDesignModelSettings()
    expect(openDesignVisibleModelIds(settings)).toEqual(openDesignKnownModelIds(settings))
    expect(openDesignKnownModelIds(settings).length).toBe(DEFAULT_MODELS.length)
    const synced = { ...settings, catalogModels: [{ id: 'future-model' }] }
    expect(openDesignVisibleModelIds(synced)).toContain('future-model')
  })

  it('an explicit empty selection still wins: nothing is advertised', () => {
    const settings = { ...defaultOpenDesignModelSettings(), enabledModelIds: [] as string[] }
    expect(openDesignVisibleModelIds(settings)).toEqual([])
  })

  it('a model the plan withholds is not advertised, unless it is forced', () => {
    // Both the card's numbers and the picker's own list come from this one function,
    // so the plan layer lives here rather than in the adapter.
    const base = defaultOpenDesignModelSettings()
    expect(openDesignVisibleModelIds(base)).toEqual(openDesignKnownModelIds(base))
    const measured = { ...base, servedModelIds: ['gpt-6-luna'] }
    expect(openDesignVisibleModelIds(measured)).toEqual(['gpt-6-luna'])
    const forced = { ...measured, forceVisibleModels: ['kimi-k3'] }
    expect(openDesignVisibleModelIds(forced)).toEqual(['gpt-6-luna', 'kimi-k3'])
    // The force list cannot rescue an id the hidden list or the tick list vetoed.
    const vetoed = { ...forced, hiddenModels: ['kimi-k3'], enabledModelIds: ['gpt-6-luna'] }
    expect(openDesignVisibleModelIds(vetoed)).toEqual(['gpt-6-luna'])
  })

  it('a hidden model stays out even when selected', () => {
    const settings = { ...defaultOpenDesignModelSettings(), hiddenModels: ['gpt-6-luna'] }
    expect(openDesignVisibleModelIds(settings)).not.toContain('gpt-6-luna')
    expect(openDesignKnownModelIds(settings)).toContain('gpt-6-luna')
  })
})
