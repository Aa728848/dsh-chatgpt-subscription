import { describe, expect, it } from 'vitest'
import { progressSectionText } from '../../src/host/runtime/progress-updates/prompt.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'
import {
  GPT_63_ENGINEERING_GUIDANCE,
  GPT_ENGINEERING_GUIDANCE,
  GPT_PROGRESS_GUIDANCE,
  appendGptEngineeringGuidance,
  gptEngineeringGuidance,
  gptEngineeringProfileOf,
} from '../../src/host/common/gpt-engineering-guidance.ts'

const TOOLS = [{ name: 'read_file', description: 'Read one file', parameters: { type: 'object' } }] as NonNullable<GenerateOptions['tools']>

describe('GPT engineering guidance profiles', () => {
  it.each(['gpt-6.3-astra', 'gpt-6-sol'])('preserves the existing owner and never repeats guidance on %s', model => {
    const base = 'custom instructions'
    const complete = appendGptEngineeringGuidance(base, TOOLS, model)
    expect(appendGptEngineeringGuidance(complete, TOOLS, model)).toBe(complete)
    const progress = progressSectionText()()
    const withSection = appendGptEngineeringGuidance(progress, TOOLS, model)
    expect(withSection).not.toContain(GPT_PROGRESS_GUIDANCE)
    expect(withSection.startsWith(progress)).toBe(true)
    expect(appendGptEngineeringGuidance(withSection, TOOLS, model)).toBe(withSection)
    const withHost = appendGptEngineeringGuidance(GPT_PROGRESS_GUIDANCE, TOOLS, model)
    expect(withHost.split(GPT_PROGRESS_GUIDANCE)).toHaveLength(2)
    expect(withHost).toContain(model === 'gpt-6.3-astra' ? GPT_63_ENGINEERING_GUIDANCE : GPT_ENGINEERING_GUIDANCE)
  })

  it.each(['gpt-6.3-astra', ' GPT-6.3-ASTRA ', 'openai/gpt-6.3-astra'])('selects the confirmed GPT-6.3 profile for %s', model => {
    expect(gptEngineeringProfileOf(model)).toBe('gpt-6.3')
  })

  it.each([undefined, '', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.3-astra:free', 'gpt-6.9-astra', 'claude-sonnet-5'])('keeps legacy or unconfirmed models on the legacy profile: %s', model => {
    expect(gptEngineeringProfileOf(model)).toBe('legacy')
  })

  it('keeps the legacy wording and progress sentence for old GPT routes', () => {
    const expected = GPT_ENGINEERING_GUIDANCE + '\n\n' + GPT_PROGRESS_GUIDANCE
    expect(gptEngineeringGuidance(TOOLS, 'gpt-6.2-sol')).toBe(expected)
    expect(appendGptEngineeringGuidance('base', TOOLS, 'gpt-6-astra')).toBe('base\n\n' + expected)
  })

  it('uses a shorter outcome- and boundary-oriented profile only for GPT-6.3 Astra', () => {
    const guidance = gptEngineeringGuidance(TOOLS, 'gpt-6.3-astra')!
    expect(guidance).toBe(GPT_63_ENGINEERING_GUIDANCE + '\n\n' + GPT_PROGRESS_GUIDANCE)
    expect(guidance).toContain('Follow repository conventions')
    expect(guidance).toContain('inspect affected call sites and shared contracts')
    expect(guidance).toContain('Verify real behavior or artifacts, not tool success messages')
    expect(guidance).toContain('broaden only as risk warrants')
    expect(guidance).toContain('never bypass permissions, approvals, sandbox restrictions, or explicit user instructions')
    expect(guidance).toContain('weaken tests to manufacture success')
    expect(guidance).toContain('Ask before substituting a result')
    expect(guidance).toContain('finish the rest and report what remains unverified and why')
    expect(guidance).not.toContain('smallest COMPLETE change')
    expect(guidance).not.toContain('repeating the ritual')
    expect(GPT_63_ENGINEERING_GUIDANCE.length).toBeLessThan(GPT_ENGINEERING_GUIDANCE.length)
  })

  it('is deterministic per profile and only injects when tools are present', () => {
    const first = gptEngineeringGuidance(TOOLS, 'openai/gpt-6.3-astra')
    const repeated = gptEngineeringGuidance(TOOLS, 'gpt-6.3-astra')
    expect(first).toBe(repeated)
    expect(appendGptEngineeringGuidance('base', TOOLS, 'gpt-6.3-astra')).toBe('base\n\n' + first)
    expect(appendGptEngineeringGuidance('', TOOLS, 'gpt-6.3-astra')).toBe(first)
    expect(gptEngineeringGuidance(undefined, 'gpt-6.3-astra')).toBeUndefined()
    expect(gptEngineeringGuidance([], 'gpt-6.3-astra')).toBeUndefined()
    expect(appendGptEngineeringGuidance('base', [], 'gpt-6.3-astra')).toBe('base')
  })
})
