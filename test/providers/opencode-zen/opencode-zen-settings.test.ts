import { describe, expect, it } from 'vitest'
import {
  defaultOpenCodeZenSettings,
  mergeOpenCodeZenSettings,
  parseOpenCodeZenCredentials,
  parseOpenCodeZenSettings,
} from '../../../src/host/providers/opencode-zen/token-store.ts'
import { OpenCodeZenAdapter } from '../../../src/host/providers/opencode-zen/adapter.ts'

describe('opencode-zen settings', () => {
  it('keeps unset and empty apart', () => {
    expect(parseOpenCodeZenSettings({}).enabledModelIds).toBeNull()
    expect(parseOpenCodeZenSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseOpenCodeZenSettings({ enabledModelIds: ['big-pickle'] }).enabledModelIds).toEqual(['big-pickle'])
  })

  it('merges a patch without collapsing the tri-state', () => {
    const current = { ...defaultOpenCodeZenSettings(), enabledModelIds: ['big-pickle'] }
    expect(mergeOpenCodeZenSettings(current, { enabled: false }).enabledModelIds).toEqual(['big-pickle'])
    expect(mergeOpenCodeZenSettings(current, { enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(mergeOpenCodeZenSettings(current, {}).enabled).toBe(true)
  })

  it('drops an effort the line never sends', () => {
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'turbo' }).defaultReasoningEffort).toBeNull()
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'high' }).defaultReasoningEffort).toBe('high')
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBe('xhigh')
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'max' }).defaultReasoningEffort).toBe('max')
  })

  it('defaults the line protocol to auto and sanitizes legacy or invalid stored values', () => {
    expect(defaultOpenCodeZenSettings().protocol).toBe('auto')
    expect(parseOpenCodeZenSettings({}).protocol).toBe('auto')
    expect(parseOpenCodeZenSettings({ protocol: 'legacy-gemini' }).protocol).toBe('auto')
    expect(parseOpenCodeZenSettings({ protocol: 1 }).protocol).toBe('auto')
    expect(parseOpenCodeZenSettings({ protocol: null }).protocol).toBe('auto')
    expect(parseOpenCodeZenSettings({ protocol: 'messages' }).protocol).toBe('messages')
  })

  it('updates the line protocol in a merge without changing other settings', () => {
    const current = { ...defaultOpenCodeZenSettings(), enabledModelIds: ['big-pickle'], protocol: 'responses' as const }
    expect(mergeOpenCodeZenSettings(current, {}).protocol).toBe('responses')
    expect(mergeOpenCodeZenSettings(current, { enabled: false })).toMatchObject({ enabled: false, enabledModelIds: ['big-pickle'], protocol: 'responses' })
    expect(mergeOpenCodeZenSettings(current, { protocol: 'messages' })).toMatchObject({ enabledModelIds: ['big-pickle'], protocol: 'messages' })
    expect(mergeOpenCodeZenSettings(current, { protocol: 'auto' }).protocol).toBe('auto')
  })

  it('accepts a credential with no key, which is the free tier', () => {
    expect(parseOpenCodeZenCredentials({}).apiKey).toBeNull()
    expect(parseOpenCodeZenCredentials({ apiKey: '  ' }).apiKey).toBeNull()
    expect(parseOpenCodeZenCredentials({ apiKey: '  sk-zen  ' }).apiKey).toBe('sk-zen')
  })

  it('honors an explicit model selection before the first live catalog fetch', async () => {
    const settings = { ...defaultOpenCodeZenSettings(), enabledModelIds: [] }
    const adapter = new OpenCodeZenAdapter(
      {} as never,
      { read: async () => settings } as never,
    )
    await expect(adapter.listModels()).resolves.toEqual([])

    const one = new OpenCodeZenAdapter(
      {} as never,
      { read: async () => ({ ...settings, enabledModelIds: ['big-pickle'] }) } as never,
    )
    await expect(one.listModels()).resolves.toMatchObject([{ id: 'big-pickle' }])
  })
})
