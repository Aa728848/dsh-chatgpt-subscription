import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'
import { NO_RESOLVED_IMAGES } from '../../src/host/common/request-images.ts'
import { buildResponsesPayload } from '../../src/host/providers/codex-chatgpt/responses-mapper.ts'
import { resolveCodexModel } from '../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { buildChatGptApiRequest } from '../../src/host/providers/chatgpt-api/mapper.ts'
import { chatGptApiFallbackEntries } from '../../src/host/providers/chatgpt-api/model-catalog.ts'
import { defaultChatGptApiSettings } from '../../src/host/providers/chatgpt-api/token-store.ts'
import { buildSub2ApiChatRequest } from '../../src/host/providers/sub2api/mapper.ts'
import { buildOpenAIRequest } from '../../src/host/providers/command-code/mapper.ts'
import { reasoningEffortsFor, wireReasoningEffort } from '../../src/host/providers/command-code/types.ts'
import { buildSub2ApiResponsesRequest } from '../../src/host/providers/sub2api/mapper-responses.ts'
import { modelEntry } from './sub2api/helpers.ts'
import { parseSub2ApiModelListing, parsePersistedSub2ApiModelEntries, resolveSub2ApiModel, sub2ApiModelOptions } from '../../src/host/providers/sub2api/model-catalog.ts'
import { isPersistentReasoningModel, PERSISTENT_REASONING_EFFORT } from '../../src/shared/persistent-mode.ts'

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

describe('Persistent mode model surface', () => {
  it('offers 持续 only on GPT-6.3 Astra', () => {
    const astra = resolveCodexModel('gpt-6.3-astra')
    const persistent = astra.reasoning?.efforts.find(effort => effort.id === PERSISTENT_REASONING_EFFORT)
    expect(persistent?.name).toBe('持续')
    expect(astra.reasoning?.efforts.at(-1)?.id).toBe(PERSISTENT_REASONING_EFFORT)
    expect(resolveCodexModel('gpt-6.2-astra').reasoning?.efforts.some(effort => effort.id === PERSISTENT_REASONING_EFFORT)).toBe(false)
  })

  it('recognizes vendor-prefixed ids without inventing suffixed variants', () => {
    expect(isPersistentReasoningModel('gpt-6.3-astra')).toBe(true)
    expect(isPersistentReasoningModel('openai/gpt-6.3-astra')).toBe(true)
    expect(isPersistentReasoningModel('gpt-6.3-astra:free')).toBe(false)
    expect(isPersistentReasoningModel('gpt-6.2-astra')).toBe(false)
  })
})

describe('Codex Persistent mode', () => {
  it('injects the persistent developer section and sends the official disabled effort', async () => {
    const payload = await buildResponsesPayload(options({ system: 'Base instructions.', reasoningEffort: PERSISTENT_REASONING_EFFORT }), {} as never)
    expect(developerText(payload)).toContain('Base instructions.')
    expect(developerText(payload)).toContain('<persistent_mode>')
    // The official client resolves its local `persistent` level to the wire effort `disabled`.
    expect(payload.reasoning).toEqual({ effort: 'disabled', context: 'all_turns' })
  })

  it('keeps an ordinary effort unchanged', async () => {
    const payload = await buildResponsesPayload(options({ reasoningEffort: 'high' }), {} as never)
    expect(payload.reasoning).toEqual({ effort: 'high', context: 'all_turns' })
    expect(developerText(payload)).not.toContain('<persistent_mode>')
  })
})

describe('Persistent mode on auxiliary requests', () => {
  it('does not leak the mode into compaction or title calls', async () => {
    const auxiliary = { reasoningEffort: PERSISTENT_REASONING_EFFORT, purpose: 'compaction' }
    const codex = await buildResponsesPayload(options(auxiliary), {} as never)
    expect(developerText(codex)).not.toContain('<persistent_mode>')
    expect(codex.reasoning).toEqual({ context: 'all_turns' })
    const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
    const body = buildChatGptApiRequest(options({ provider: 'chatgpt-api', ...auxiliary }), NO_RESOLVED_IMAGES, { entry, settings: defaultChatGptApiSettings() })
    expect(body).not.toHaveProperty('background')
    expect(body).not.toHaveProperty('reasoning')
    expect(body.tools).toBeUndefined()
  })
})

describe('ChatGPT API Persistent reasoning', () => {
  const entry = chatGptApiFallbackEntries().find(candidate => candidate.id === 'gpt-6.3-astra')!
  const settings = { ...defaultChatGptApiSettings(), serverCompaction: false, fastMode: false, reasoningSummary: null }

  it('sends the beta deadline, hosted clock and background mode without an effort or output cap', () => {
    const body = buildChatGptApiRequest(options({ provider: 'chatgpt-api', reasoningEffort: PERSISTENT_REASONING_EFFORT, maxTokens: 4096 }), NO_RESOLVED_IMAGES, { entry, settings })
    expect(body).toMatchObject({ background: true })
    expect(body.reasoning).toEqual({ experimental: { persistent: { deadline: '24h' } } })
    expect(body.tools).toContainEqual({ type: 'clock' })
    expect(body).not.toHaveProperty('max_output_tokens')
    expect(JSON.stringify(body)).toContain('persistent_mode')
  })

  it('keeps ordinary reasoning and the output cap when the mode is off', () => {
    const body = buildChatGptApiRequest(options({ provider: 'chatgpt-api', reasoningEffort: 'high', maxTokens: 4096 }), NO_RESOLVED_IMAGES, { entry, settings })
    expect(body.background).toBeUndefined()
    expect(body.reasoning).toEqual({ effort: 'high' })
    expect(body.max_output_tokens).toBe(4096)
  })
})

describe('Command Code without Persistent support', () => {
  it('hides the mode and ignores stale selections', () => {
    expect(reasoningEffortsFor('gpt-6.3-astra')).not.toContain(PERSISTENT_REASONING_EFFORT)
    expect(reasoningEffortsFor('gpt-6.2-astra')).not.toContain(PERSISTENT_REASONING_EFFORT)
    expect(wireReasoningEffort(PERSISTENT_REASONING_EFFORT)).toBeUndefined()
    const body = buildOpenAIRequest(options({ provider: 'command-code', model: 'gpt-6.3-astra', reasoningEffort: PERSISTENT_REASONING_EFFORT })) as Record<string, unknown>
    expect(JSON.stringify(body.messages)).not.toContain('<persistent_mode>')
    expect(body).not.toHaveProperty('reasoning_effort')
  })
})

describe('Sub2API without Persistent support', () => {
  const entry = modelEntry({ id: 'gpt-6.3-astra', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' })
  const settings = { enabled: true, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null }

  it('keeps the mode out of live and cached catalogs and picker options', () => {
    const raw = { ...entry, reasoningEfforts: ['high', 'persistent'], defaultReasoningEffort: 'persistent' }
    for (const entries of [parseSub2ApiModelListing({ data: [raw] }), parsePersistedSub2ApiModelEntries([raw])!]) {
      const model = resolveSub2ApiModel(entries, entry.id)
      expect(model?.reasoningEfforts).toEqual(['high'])
      expect(model?.defaultReasoningEffort).not.toBe('persistent')
      expect(sub2ApiModelOptions(entries, settings as never)[0]?.reasoningEfforts).toEqual(['high'])
    }
  })

  it('ignores stale selections on Chat', () => {
    const body = buildSub2ApiChatRequest(options({ provider: 'sub2api', reasoningEffort: PERSISTENT_REASONING_EFFORT }), new Map(), entry, settings as never) as Record<string, unknown>
    expect(JSON.stringify(body.messages)).not.toContain('<persistent_mode>')
    expect(body).not.toHaveProperty('reasoning_effort')
  })

  it('ignores stale selections on Responses', () => {
    const body = buildSub2ApiResponsesRequest(options({ provider: 'sub2api', reasoningEffort: PERSISTENT_REASONING_EFFORT }), new Map(), entry, settings as never)
    expect(JSON.stringify(body)).not.toContain('<persistent_mode>')
    expect(body).not.toHaveProperty('reasoning')
  })
})
