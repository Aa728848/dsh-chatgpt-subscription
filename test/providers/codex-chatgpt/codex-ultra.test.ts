import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../../src/host/common/llm-compat.ts'
import { buildResponsesPayload } from '../../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { parseListing } from '../../../src/host/providers/codex-chatgpt/codex-catalog.ts'
import { resolveCodexModel } from '../../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { codexUltraWireEffort } from '../../../src/shared/model-catalog.ts'
import { ULTRA_MODE_INSTRUCTIONS } from '../../../src/shared/ultra-mode.ts'

function options(overrides: Record<string, unknown> = {}): GenerateOptions {
  return {
    provider: 'codex-chatgpt',
    model: 'gpt-6.3-astra',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...overrides,
  } as unknown as GenerateOptions
}

function developerText(payload: { input: Array<Record<string, unknown>> }): string {
  return payload.input
    .filter(item => item.role === 'developer')
    .flatMap(item => Array.isArray(item.content) ? item.content : [])
    .map(part => String((part as Record<string, unknown>).text ?? ''))
    .join('\n')
}

const levels = (model: string) => resolveCodexModel(model).reasoning?.efforts.map(effort => String(effort.id))

describe('Codex Ultra level', () => {
  it('sits between max and Persistent where the official catalog lists it', () => {
    expect(levels('gpt-6.3-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
    expect(levels('gpt-6.2-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
    expect(levels('gpt-6-sol')).toContain('ultra')
    // The official catalog gives the Luna models no Ultra, and an unknown id inherits none.
    expect(levels('gpt-6-luna')).not.toContain('ultra')
    expect(levels('gpt-5.6-luna')).not.toContain('ultra')
    expect(levels('gpt-unknown-next')).not.toContain('ultra')
  })

  it('keeps Ultra and its multi-agent level from the live listing', () => {
    const [entry] = parseListing({ models: [{
      slug: 'gpt-6.3-astra',
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effort => ({ effort })),
      multi_agent_reasoning_effort: 'xhigh',
    }] })
    expect(entry?.multiAgentReasoningEffort).toBe('xhigh')
    expect(levels('gpt-6.3-astra')).toEqual(resolveCodexModel('gpt-6.3-astra', undefined, [entry!]).reasoning?.efforts.map(effort => String(effort.id)))
  })

  it('resolves to the effort the official client sends', () => {
    expect(codexUltraWireEffort('gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])).toBe('xhigh')
    // No multi-agent level stated: the official resolver falls back to max.
    expect(codexUltraWireEffort('gpt-6-sol', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])).toBe('max')
    // A stated level the model does not accept is ignored.
    expect(codexUltraWireEffort('gpt-x', ['low', 'medium', 'high'], 'xhigh')).toBe('high')
  })

  it('sends the resolved effort and the proactive delegation hint on the main turn', async () => {
    const payload = await buildResponsesPayload(options({ reasoningEffort: 'ultra' }), {} as never)
    expect(payload.reasoning).toEqual({ effort: 'xhigh', context: 'all_turns' })
    expect(developerText(payload)).toContain(ULTRA_MODE_INSTRUCTIONS)

    const sol = await buildResponsesPayload(options({ model: 'gpt-6-sol', reasoningEffort: 'ultra' }), {} as never)
    expect((sol.reasoning as { effort?: string }).effort).toBe('max')
  })

  it('keeps the effort but not the hint on auxiliary calls', async () => {
    const payload = await buildResponsesPayload(options({ reasoningEffort: 'ultra', purpose: 'compaction' }), {} as never)
    expect(payload.reasoning).toEqual({ effort: 'xhigh', context: 'all_turns' })
    expect(developerText(payload)).not.toContain('<multi_agent_mode>')
  })
})
