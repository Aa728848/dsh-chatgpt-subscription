import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import { resolveModelCapabilityTier } from '../../../src/host/common/model-capability-tier.ts'
import { resolveModelFacts } from '../../../src/host/common/model-facts.ts'
import { buildMinimaxRequest, maxOutputTokensFor } from '../../../src/host/providers/minimax-code/mapper.ts'
import { MINIMAX_CODE_MODELS, effortForModel, isMinimaxCodeModelId, minimaxCodeModelDef, minimaxCodeModelIds, resolveMinimaxCodeEnabledModelIds } from '../../../src/host/providers/minimax-code/model-catalog.ts'
import { PROVIDER_ID } from '../../../src/host/providers/minimax-code/types.ts'

const DEEPSEEK = 'DeepSeek-Flash'

function effort(value: string): GenerateOptions['reasoningEffort'] {
  return value as GenerateOptions['reasoningEffort']
}

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    model: DEEPSEEK,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello there' }] } as Message],
    ...overrides,
  } as GenerateOptions
}

describe('the MiniMax Code DeepSeek-Flash catalog entry', () => {
  it('publishes the exact M Plan wire id and its declared capabilities', () => {
    expect(minimaxCodeModelDef(DEEPSEEK)).toMatchObject({
      id: 'DeepSeek-Flash',
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1_000_000,
      optionalContextWindow: null,
      maxTokens: 393_216,
      inputModalities: ['text', 'image'],
      thinking: 'toggle',
      defaultReasoningEffort: null,
      supportsExplicitCache: false,
      maxAttachments: null,
      maxImageBytes: null,
      maxVideoBytes: null,
      filesApiDocumented: false,
    })
    expect(minimaxCodeModelDef(DEEPSEEK)?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(isMinimaxCodeModelId(DEEPSEEK)).toBe(true)
    expect(MINIMAX_CODE_MODELS.filter(model => model.id === DEEPSEEK)).toHaveLength(1)
    expect(maxOutputTokensFor(DEEPSEEK)).toBe(393_216)
  })

  it('adds the sixth model to untouched five-model defaults while preserving explicit selections', () => {
    const previousDefault = ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M3', 'MiniMax-M3.1-Flash', 'MiniMax-M4']
    expect(resolveMinimaxCodeEnabledModelIds(previousDefault)).toEqual(minimaxCodeModelIds())
    expect(minimaxCodeModelIds()).toHaveLength(6)
    expect(resolveMinimaxCodeEnabledModelIds([DEEPSEEK])).toEqual([DEEPSEEK])
    const narrowed = ['MiniMax-M3', 'MiniMax-M4']
    expect(resolveMinimaxCodeEnabledModelIds(narrowed)).toEqual(narrowed)
    expect(resolveMinimaxCodeEnabledModelIds(narrowed)).not.toContain(DEEPSEEK)
  })

  it('keeps the DeepSeek alias scoped to MiniMax Code and gives it the standard capability tier', () => {
    expect(resolveModelCapabilityTier(DEEPSEEK, PROVIDER_ID)).toBe('standard')
    expect(resolveModelCapabilityTier(DEEPSEEK, 'opencode-go')).toBeUndefined()
    expect(resolveModelFacts(PROVIDER_ID, DEEPSEEK)).toMatchObject({
      id: DEEPSEEK,
      provider: 'minimax-code',
      wireId: DEEPSEEK,
      identity: 'provider-alias',
      canonicalId: 'deepseek/deepseek-v4.1-flash-1214',
      resolvedVersion: 'DeepSeek-V4.1-Flash-1214',
    })
  })
})

describe('MiniMax Code DeepSeek-Flash requests', () => {
  it('uses the Anthropic adaptive-thinking switch and keeps unset effort off the wire', () => {
    const body = buildMinimaxRequest(options())
    expect(body.model).toBe(DEEPSEEK)
    expect(body.max_tokens).toBe(393_216)
    expect(body.thinking).toEqual({ type: 'adaptive' })
    expect(body.output_config).toBeUndefined()
  })

  it('sends only the three declared DeepSeek efforts and can disable thinking', () => {
    for (const level of ['low', 'high', 'max']) {
      const body = buildMinimaxRequest(options({ reasoningEffort: effort(level), temperature: 0.2 }))
      expect(body.thinking).toEqual({ type: 'adaptive' })
      expect(body.output_config).toEqual({ effort: level })
      expect(body.temperature).toBeUndefined()
    }
    expect(effortForModel(DEEPSEEK, 'medium')).toBeNull()
    expect(buildMinimaxRequest(options({ reasoningEffort: effort('medium') })).output_config).toBeUndefined()
    const off = buildMinimaxRequest(options({ reasoningEffort: effort('none'), temperature: 0.2 }))
    expect(off.thinking).toEqual({ type: 'disabled' })
    expect(off.output_config).toBeUndefined()
    expect(off.temperature).toBe(0.2)
  })
})
