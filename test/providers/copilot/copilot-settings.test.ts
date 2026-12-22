import { describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { CopilotSettingsStore, defaultCopilotSettings, mergeCopilotSettings, parseCopilotCredentials, parseCopilotSettings } from '../../../src/host/providers/copilot/token-store.ts'
import { copilotAccountQuota, parseCopilotPoolData } from '../../../src/host/providers/copilot/account-pool.ts'
import { copilotCacheStats, recordCopilotCacheUsage, resetCopilotCacheStats } from '../../../src/host/providers/copilot/cache-stats.ts'

describe('Copilot settings', () => {
  it('keeps the three model-selection states apart', () => {
    expect(parseCopilotSettings({}).enabledModelIds).toBeNull()
    expect(parseCopilotSettings({ enabledModelIds: [] }).enabledModelIds).toEqual([])
    expect(parseCopilotSettings({ enabledModelIds: ['a', 'a', ' b '] }).enabledModelIds).toEqual(['a', 'b'])
    expect(defaultCopilotSettings().enabledModelIds).toBeNull()
  })

  it('merges a patch without erasing a state the patch does not mention', () => {
    const current = { ...defaultCopilotSettings(), enabledModelIds: [] }
    expect(mergeCopilotSettings(current, { enabled: false }).enabledModelIds).toEqual([])
    expect(mergeCopilotSettings(current, { enabledModelIds: null }).enabledModelIds).toBeNull()
    expect(mergeCopilotSettings(current, { defaultReasoningEffort: 'high' }).defaultReasoningEffort).toBe('high')
    expect(mergeCopilotSettings(current, { defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort).toBe('xhigh')
    expect(mergeCopilotSettings(current, { defaultReasoningEffort: 'max' }).defaultReasoningEffort).toBe('max')
    expect(parseCopilotSettings({ defaultReasoningEffort: 'bogus' }).defaultReasoningEffort).toBeNull()
  })

  it('writes and reads the document through the store', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'copilot-settings-'))
    const store = new CopilotSettingsStore(path.join(dir, 'settings.json'))
    const written = await store.update({ enabled: false, enabledModelIds: [] })
    expect(written).toMatchObject({ enabled: false, enabledModelIds: [] })
    expect(await store.read()).toMatchObject({ enabled: false, enabledModelIds: [] })
  })

  it('rejects a credential that names no account', () => {
    expect(() => parseCopilotCredentials({ githubToken: 'ghu_x' })).toThrow(/no GitHub login/i)
    expect(() => parseCopilotCredentials({ login: 'octocat' })).toThrow(/token is required/i)
    expect(parseCopilotCredentials({ githubToken: ' ghu_x ', login: 'octocat' })).toMatchObject({ githubToken: 'ghu_x', host: 'github.com' })
  })
})

describe('Copilot pool data', () => {
  it('parses accounts, drops corrupt rows and keeps the quota it read', () => {
    const data = parseCopilotPoolData({
      version: 1,
      rotationStrategy: 'round-robin',
      activeAccountId: 'gh:github.com:octocat',
      accounts: [
        { id: 'gh:github.com:octocat', alias: 'work', credentials: { githubToken: 'ghu_a', login: 'octocat' }, addedAt: 1, isPrimary: true, planLabel: 'Pro', quota: [{ key: 'premium_interactions', entitlement: 500, remaining: 100 }], quotaFetchedAt: 9 },
        { id: 'broken', credentials: { login: 'nobody' } },
      ],
    })
    expect(data.accounts).toHaveLength(1)
    expect(data.rotationStrategy).toBe('round-robin')
    expect(data.activeAccountId).toBe('gh:github.com:octocat')
    const quota = copilotAccountQuota(data.accounts[0])
    expect(quota?.windows[0]).toMatchObject({ label: 'premium_interactions', usedPercent: 80 })
  })
})

describe('Copilot cache statistics', () => {
  it('reports an unknown hit rate rather than 0% when nothing was measured', () => {
    resetCopilotCacheStats()
    expect(copilotCacheStats().hitRatePercent).toBeNull()
    recordCopilotCacheUsage({ inputTokens: 1000, outputTokens: 10, cachedTokens: 250, totalTokens: 1010, at: 1 })
    expect(copilotCacheStats()).toMatchObject({ requests: 1, inputTokens: 1000, cachedTokens: 250, hitRatePercent: 25 })
    resetCopilotCacheStats()
    recordCopilotCacheUsage({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, at: 2 })
    expect(copilotCacheStats().hitRatePercent).toBeNull()
  })
})
