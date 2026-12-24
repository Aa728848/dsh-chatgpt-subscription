import { describe, expect, it } from 'vitest'
import { resolveModelCapabilityTier } from '../../src/host/common/model-capability-tier.ts'
import { matchOpenModelProfile } from '../../src/host/runtime/open-models/index.ts'

describe('Hy4.1 flash route identity and runtime profile', () => {
  it('classifies the exact new ids and route-scoped legacy aliases as lightweight', () => {
    expect(resolveModelCapabilityTier('hy4.1-flash', 'workbuddy-subscription')).toBe('lightweight')
    expect(resolveModelCapabilityTier('hy4.1-flash-paid', 'workbuddy-subscription')).toBe('lightweight')
    expect(resolveModelCapabilityTier('hy4-flash', 'opencode-go')).toBe('lightweight')
    expect(resolveModelCapabilityTier('hy4-flash-free', 'opencode-zen')).toBe('lightweight')
    expect(resolveModelCapabilityTier('tencent/hy4.1-flash', 'command-code')).toBe('lightweight')
    expect(resolveModelCapabilityTier('hy4.1-flash-paid', 'opencode-go')).toBeUndefined()
    expect(resolveModelCapabilityTier('hy4-flash-free', 'tencent-tokenhub')).toBeUndefined()
    expect(resolveModelCapabilityTier('hy4.1-flash-free', 'workbuddy-subscription')).toBeUndefined()
  })

  it('matches Hy4.1 flash on its exact ids and explicit legacy-id overrides only', () => {
    for (const [model, provider] of [
      ['hy4.1-flash', 'workbuddy-subscription'],
      ['HY4.1-FLASH', 'workbuddy-subscription'],
      ['hy4.1-flash-paid', 'workbuddy-subscription'],
      ['hy4-flash', 'opencode-go'],
      ['hy4-flash-free', 'opencode-zen'],
      ['tencent/hy4.1-flash', 'command-code'],
    ] as const) {
      expect(matchOpenModelProfile(model, provider)?.family, `${provider}/${model}`).toBe('hunyuan-hy41-flash')
    }
    // Tencent TokenHub still serves the previous Hy4 flash, and gateway-private spellings do not leak.
    expect(matchOpenModelProfile('hy4-flash', 'tencent-tokenhub')?.family).toBe('hunyuan-hy4')
    expect(matchOpenModelProfile('tencent/hy4-flash', 'command-code')?.family).toBe('hunyuan-hy4')
    expect(matchOpenModelProfile('hy4.1-flash-paid', 'opencode-go')).toBeUndefined()
    expect(matchOpenModelProfile('hy4-flash-free', 'tencent-tokenhub')).toBeUndefined()
    expect(matchOpenModelProfile('hy4.1-flash-free', 'workbuddy-subscription')).toBeUndefined()
    expect(matchOpenModelProfile('hy4.1', 'workbuddy-subscription')).toBeUndefined()
  })

  it('registers the official hybrid-attention architecture without unmeasured discipline text', () => {
    const profile = matchOpenModelProfile('hy4.1-flash', 'workbuddy-subscription')
    expect(profile).toMatchObject({
      family: 'hunyuan-hy41-flash',
      label: 'Hunyuan-Hy4.1-Flash',
      camp: 'swa-deep',
      anchorTier: 'swa-deep',
      anchorReferenceWindow: 1_048_576,
      prefixCacheGuard: true,
      cacheWarmup: true,
      observationHeader: true,
      stateAnchor: true,
      stateAnchorMode: 'full',
      collapseGuard: true,
    })
    expect(profile?.disciplineText).toBeUndefined()
  })
})
