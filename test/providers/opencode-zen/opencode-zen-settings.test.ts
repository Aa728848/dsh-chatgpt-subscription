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
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBeNull()
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'high' }).defaultReasoningEffort).toBe('high')
    expect(parseOpenCodeZenSettings({ defaultReasoningEffort: 'max' }).defaultReasoningEffort).toBe('max')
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
