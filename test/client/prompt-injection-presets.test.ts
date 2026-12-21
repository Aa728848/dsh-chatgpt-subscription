import { describe, expect, it } from 'vitest'
import { fetchPromptInjectionPresets } from '../../src/client/features/progress-updates/prompt-injection-presets.ts'
import { parsePromptInjectionIdList, parsePromptInjectionPresetsBody, togglePromptInjectionPresetExcluded } from '../../src/shared/prompt-injection.ts'

describe('prompt injection preset selection', () => {
  it('parses legacy id lists and toggles canonical preset ids without dropping unknown entries', () => {
    expect(parsePromptInjectionIdList(' direct，DISPATCH,\n custom , ')).toEqual(['direct', 'DISPATCH', 'custom'])
    expect(parsePromptInjectionIdList(undefined)).toEqual([])
    expect(togglePromptInjectionPresetExcluded('DISPATCH, old-id', 'direct', true)).toBe('DISPATCH, old-id, direct')
    expect(togglePromptInjectionPresetExcluded('DISPATCH, old-id, direct', 'dispatch', false)).toBe('old-id, direct')
    expect(togglePromptInjectionPresetExcluded('direct', 'direct', false)).toBe('')
  })

  it('validates the catalog payload and strips unrelated fields', () => {
    expect(parsePromptInjectionPresetsBody(null)).toBeUndefined()
    expect(parsePromptInjectionPresetsBody({ ok: false, presets: [] })).toBeUndefined()
    expect(parsePromptInjectionPresetsBody({ ok: true, presets: 'none' })).toBeUndefined()
    expect(parsePromptInjectionPresetsBody({ ok: true, presets: [
      { id: 'direct', name: 'Direct', description: 'Plain', broken: 'hidden', internal: true },
      { id: 'dispatch' }, { id: 'DIRECT', name: 'Duplicate' }, { id: 1 }, null,
    ] })).toEqual([{ id: 'direct', name: 'Direct', description: 'Plain' }, { id: 'dispatch' }])
  })

  it('fetches the same-origin preset catalog and surfaces request failures', async () => {
    const seen: Array<{ url: string; method: string | undefined }> = []
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method })
      return { ok: true, json: async () => ({ ok: true, presets: [{ id: 'direct', name: 'Direct' }] }) }
    }) as unknown as typeof fetch
    await expect(fetchPromptInjectionPresets(fetchImpl)).resolves.toEqual([{ id: 'direct', name: 'Direct' }])
    expect(seen).toEqual([{ url: 'api/dsh-chatgpt-subscription/prompt-injection/presets', method: 'GET' }])
    const unavailable = (async () => ({ ok: false })) as unknown as typeof fetch
    await expect(fetchPromptInjectionPresets(unavailable)).rejects.toThrow('preset-request-failed')
    const malformed = (async () => ({ ok: true, json: async () => ({ ok: true }) })) as unknown as typeof fetch
    await expect(fetchPromptInjectionPresets(malformed)).rejects.toThrow('invalid-preset-response')
    await expect(fetchPromptInjectionPresets(null as unknown as typeof fetch)).rejects.toThrow('fetch-unavailable')
  })
})
