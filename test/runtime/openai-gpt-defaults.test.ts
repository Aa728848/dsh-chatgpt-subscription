import { describe, expect, it } from 'vitest'
import {
  OPENAI_GPT_DEFAULT_CONTEXT_WINDOW,
  OPENAI_GPT_DEFAULT_OUTPUT_TOKENS,
  OPENAI_GPT_62_63_CONTEXT_WINDOW,
  openAiGptContextWindow,
  openAiGptReservedOutputTokens,
} from '../../src/host/common/openai-gpt-defaults.ts'

describe('OpenAI GPT context defaults', () => {
  it('uses the Codex-scale window for GPT-5/6 routes', () => {
    expect(openAiGptContextWindow('gpt-5.4')).toBe(OPENAI_GPT_DEFAULT_CONTEXT_WINDOW)
    expect(openAiGptContextWindow('gpt-5.6-sol')).toBe(OPENAI_GPT_DEFAULT_CONTEXT_WINDOW)
    expect(openAiGptContextWindow('gpt-6.3-astra')).toBe(OPENAI_GPT_62_63_CONTEXT_WINDOW)
    // 6.2 and 6.3 intentionally share the larger 500K tier.
    expect(openAiGptContextWindow('gpt-6.2-astra')).toBe(OPENAI_GPT_62_63_CONTEXT_WINDOW)
    expect(openAiGptContextWindow('gpt-6.2-sol')).toBe(OPENAI_GPT_62_63_CONTEXT_WINDOW)
    expect(openAiGptContextWindow('gpt-5.3-codex-spark')).toBe(258_000)
  })

  it('keeps the larger Codex tier and ignores unknown families', () => {
    expect(openAiGptContextWindow('gpt-6.1-sol')).toBe(500_000)
    expect(openAiGptContextWindow('gpt-6.1-terra')).toBe(500_000)
    expect(openAiGptContextWindow('gpt-5.2')).toBe(OPENAI_GPT_DEFAULT_CONTEXT_WINDOW)
    expect(openAiGptContextWindow('gpt-4o')).toBeUndefined()
    expect(openAiGptContextWindow('claude-opus-5')).toBeUndefined()
  })

  it('recognizes a provider-prefixed wire id', () => {
    expect(openAiGptContextWindow('openai/gpt-6.3-astra')).toBe(OPENAI_GPT_62_63_CONTEXT_WINDOW)
  })

  it('caps only the GPT planning reservation and keeps non-GPT declarations', () => {
    expect(openAiGptReservedOutputTokens('gpt-6.3-astra', 128_000)).toBe(OPENAI_GPT_DEFAULT_OUTPUT_TOKENS)
    expect(openAiGptReservedOutputTokens('gpt-5.4', undefined)).toBe(OPENAI_GPT_DEFAULT_OUTPUT_TOKENS)
    expect(openAiGptReservedOutputTokens('gpt-4o', 16_384)).toBe(16_384)
    expect(openAiGptReservedOutputTokens('claude-opus-5', 128_000)).toBe(128_000)
  })
})
