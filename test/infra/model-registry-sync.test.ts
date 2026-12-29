// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { auditModelRegistries } from '../../scripts/check-model-registries.ts'
import { MODEL_FACT_RECORDS } from '../../src/host/common/model-facts-data.ts'
import { modelVendorGroup } from '../../src/client/common/model-vendors.ts'
import { resolveModelCapabilityTier } from '../../src/host/common/model-capability-tier.ts'
import { CONTROLLED_PROVIDERS } from '../../src/host/common/model-request-control.ts'
import { DIAGNOSTIC_PROVIDERS } from '../../src/host/common/request-diagnostics.ts'
import { PROMPT_CACHE_POLICIES } from '../../src/host/common/prompt-cache-policy.ts'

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

  it('route-scopes every Doubao Work capability tier and never binds dynamic or similar ids', () => {
    const expected = [
      ['seed-lite-7b', 'lightweight'],
      ['deepseek-v4-1-flash', 'standard'],
      ['kimi-k3-1-pro', 'standard'],
      ['kimi-k3-1-pro-highspeed', 'standard'],
      ['kimi-k3', 'standard'],
      ['glm-5-3', 'standard'],
      ['glm-5-3-flash', 'lightweight'],
      ['deepseek-v4-pro-ga', 'standard'],
      ['doubao-2-1-pro', 'standard'],
      ['glm-5-4', 'standard'],
      ['qwen4-max', 'standard'],
      ['qwen3-8-max', 'standard'],
      ['mimo-v2-6-flash', 'lightweight'],
      ['mimo-v2-6-pro', 'standard'],
      ['minimax-m4', 'standard'],
    ] as const
    for (const [model, tier] of expected) {
      expect(resolveModelCapabilityTier(model, 'doubao-work'), model).toBe(tier)
    }
    for (const model of ['auto', 'deepseek-v4-1-flash-high', 'seed-lite-7b-x', 'kimi-k3-1-pro-max']) {
      expect(resolveModelCapabilityTier(model, 'doubao-work'), model).toBeUndefined()
    }
    expect(resolveModelCapabilityTier('seed-lite-7b', 'kimi-code')).toBeUndefined()
    expect(resolveModelCapabilityTier('glm-5-4', 'relayone')).toBeUndefined()
  })

  it('groups Doubao and Seed ids under the explicit Doubao vendor and leaves sibling vendors intact', () => {
    const expected = [
      ['seed-lite-7b', 'doubao'],
      ['doubao-2-1-pro', 'doubao'],
      ['deepseek-v4-1-flash', 'deepseek'],
      ['kimi-k3-1-pro', 'moonshot'],
      ['glm-5-3', 'zai'],
      ['qwen4-max', 'qwen'],
      ['mimo-v2-6-flash', 'xiaomi'],
      ['minimax-m4', 'minimax'],
    ] as const
    for (const [model, vendor] of expected) {
      expect(modelVendorGroup(model, 'Other'), model).toMatchObject({ key: vendor })
    }
    expect(modelVendorGroup('seed-lite-7b', 'Other').label).toBe('Doubao')
    expect(modelVendorGroup('doubao-2-1-pro', 'Other').label).toBe('Doubao')
  })

  it('registers Doubao Work for request control and diagnostics while keeping prompt caching disabled', () => {
    expect(CONTROLLED_PROVIDERS).toContain('doubao-work')
    expect(DIAGNOSTIC_PROVIDERS).toContain('doubao-work')
    expect(PROMPT_CACHE_POLICIES['doubao-work']).toMatchObject({
      mode: 'none', scope: 'unknown', staticPrefix: false, coldStart: 'off', stickyImages: false,
      affinity: false, waitWarmup: false, hint: false, waitJobs: false,
    })
    expect(PROMPT_CACHE_POLICIES['doubao-work']?.ttlMs).toBeUndefined()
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
