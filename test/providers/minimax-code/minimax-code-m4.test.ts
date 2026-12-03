import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import { buildMinimaxRequest, countMinimaxCacheBreakpoints, maxOutputTokensFor } from '../../../src/host/providers/minimax-code/mapper.ts'
import {
  MINIMAX_CODE_MODELS,
  minimaxCodeModelDef,
  minimaxCodeModelIds,
  resolveMinimaxCodeEnabledModelIds,
} from '../../../src/host/providers/minimax-code/model-catalog.ts'

const M4 = 'MiniMax-M4'

function effort(value: string | undefined): GenerateOptions['reasoningEffort'] {
  return value as GenerateOptions['reasoningEffort']
}

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    model: M4,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Hello there' }] } as Message,
    ],
    ...overrides,
  } as GenerateOptions
}

describe('the MiniMax M4 catalog entry', () => {
  it('publishes the official id, window, ceiling and recommended request default', () => {
    const model = minimaxCodeModelDef(M4)
    expect(model).toMatchObject({
      id: M4,
      name: 'MiniMax M4',
      contextWindow: 512_000,
      optionalContextWindow: 1_000_000,
      maxTokens: 262_144,
      defaultMaxTokens: 131_072,
      thinking: 'forced-effort',
      supportsExplicitCache: false,
    })
    expect(model?.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(model?.defaultReasoningEffort).toBeNull()
    expect(maxOutputTokensFor(M4, 1_000_000)).toBe(131_072)
  })

  it('advertises all three modalities the official coding-tool configs declare', () => {
    expect(minimaxCodeModelDef(M4)?.inputModalities).toEqual(['text', 'image', 'video'])
  })

  it('is part of the shipped catalog exactly once', () => {
    expect(minimaxCodeModelIds().filter((id) => id === M4)).toEqual([M4])
    expect(MINIMAX_CODE_MODELS.some((model) => model.id === M4)).toBe(true)
  })
})

describe('MiniMax M4 requests', () => {
  it('sends the exact id and no thinking controls when no level was picked', () => {
    const body = buildMinimaxRequest(options())
    expect(body.model).toBe(M4)
    expect(body.max_tokens).toBe(131_072)
    expect(body.thinking).toBeUndefined()
    expect(body.output_config).toBeUndefined()
  })

  it('sends every documented effort level at the top level', () => {
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const body = buildMinimaxRequest(options({ reasoningEffort: effort(level) }))
      expect(body.output_config).toEqual({ effort: level })
      expect(body.thinking).toBeUndefined()
    }
  })

  it('cannot turn thinking off, so it sends neither a disabled object nor a level', () => {
    const body = buildMinimaxRequest(options({ reasoningEffort: effort('none') }))
    expect(body.thinking).toBeUndefined()
    expect(body.output_config).toBeUndefined()
  })

  it('uses automatic caching and sends no explicit cache_control breakpoints', () => {
    const body = buildMinimaxRequest(options({ system: 'system prompt' }))
    expect(countMinimaxCacheBreakpoints(body)).toBe(0)
    expect(body.system).toBe('system prompt')
  })
})

describe('the pre-M4 default selection', () => {
  it('tracks the grown catalog instead of hiding the new model', () => {
    const previousDefault = [
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M3',
      'MiniMax-M3.1-Flash',
    ]
    expect(resolveMinimaxCodeEnabledModelIds(previousDefault)).toEqual(minimaxCodeModelIds())
  })

  it('leaves a genuinely narrowed selection alone', () => {
    expect(resolveMinimaxCodeEnabledModelIds(['MiniMax-M3'])).toEqual(['MiniMax-M3'])
  })

  it('does not overwrite a same-sized list that replaced one old model', () => {
    const customized = [
      'MiniMax-M2.7',
      'MiniMax-M2.7-highspeed',
      'MiniMax-M3',
      'MiniMax-M4',
    ]
    expect(resolveMinimaxCodeEnabledModelIds(customized)).toEqual(customized)
  })
})
