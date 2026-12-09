// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { auditModelRegistries } from '../../scripts/check-model-registries.ts'
import { MODEL_FACT_RECORDS } from '../../src/host/common/model-facts-data.ts'
import { modelVendorGroup } from '../../src/client/common/model-vendors.ts'

describe('model registry cross-synchronization gate', () => {
  it('keeps model facts, capability tiers, open-model profiles, cache policies, and pruner guards in sync', () => {
    const result = auditModelRegistries()
    expect(
      result.violations,
      result.violations.map(v => `[${v.rule}] ${v.target}: ${v.message}`).join('\n'),
    ).toEqual([])
    expect(result.stats.concreteFactRecords).toBeGreaterThan(0)
    expect(result.stats.exactTiers).toBeGreaterThan(0)
    expect(result.stats.openModelProfiles).toBeGreaterThan(0)
  })

  it('classifies every concrete model fact into a known client vendor group rather than Other', () => {
    const ungrouped: string[] = []
    for (const record of MODEL_FACT_RECORDS) {
      if (record.identity !== 'exact' && record.identity !== 'provider-alias') continue
      const group = modelVendorGroup(record.id, 'Other')
      if (group.key === 'other') {
        ungrouped.push(`${record.provider}/${record.id}`)
      }
    }
    expect(ungrouped, 'Add missing vendor rules to src/client/common/model-vendors.ts').toEqual([])
  })

  it('fails loudly when a newly added model forgets to sync capability tier, open-model profile, or cache policy', () => {
    // Negative proof: dropping a tier entry or adding an unregistered concrete fact must fail the audit.
    const missingTier = auditModelRegistries({
      resolveTier: (model, provider) => (model === 'MiniMax-M4' && provider === 'minimax-code' ? undefined : 'standard'),
    })
    expect(missingTier.violations.some(v => v.rule === 'fact-requires-capability-tier' && v.target === 'minimax-code/MiniMax-M4')).toBe(true)

    // Negative proof: binding a dynamic route into capability tiers must fail the audit.
    const dynamicBound = auditModelRegistries({
      exactTiers: { auto: 'frontier' },
      resolveTier: () => 'standard',
    })
    expect(dynamicBound.violations.some(v => v.rule === 'tier-forbids-dynamic-route' && v.target === 'auto')).toBe(true)
    expect(dynamicBound.violations.some(v => v.rule === 'non-concrete-fact-forbids-capability-tier')).toBe(true)

    // Negative proof: an open-model family without a profile must fail the audit.
    const orphanFamily = auditModelRegistries({
      openModelProfiles: {},
    })
    expect(orphanFamily.violations.some(v => v.rule === 'open-model-family-requires-profile')).toBe(true)

    // Negative proof: a new caching provider missing from pruner skip list must fail the audit.
    const missingPrunerSkip = auditModelRegistries({
      controlledProviders: ['new-cached-line'],
      promptCachePolicies: { 'new-cached-line': { mode: 'automatic' } },
      prunerSkipProviders: ['kimi-code'],
      thinkingSignatureProtectedProviders: new Set(['claude']),
    })
    expect(missingPrunerSkip.violations.some(v => v.rule === 'cached-provider-requires-pruner-skip' && v.target === 'new-cached-line')).toBe(true)
    expect(missingPrunerSkip.violations.some(v => v.rule === 'signature-protected-provider-requires-pruner-skip' && v.target === 'claude')).toBe(true)
  })
})
