import { describe, expect, it } from 'vitest'
import { resolveModelFacts } from '../../../src/host/common/model-facts.ts'
import { resolveModelCapabilityTier } from '../../../src/host/common/model-capability-tier.ts'
import { matchOpenModelFamily } from '../../../src/host/runtime/open-models/identity.ts'
import { isDeepSeekV41Flash, resolveDeepSeekFlashGeneration } from '../../../src/host/runtime/deepseek-v41-flash/match.ts'
import { insertReasoningSeed, reasoningSeedCarriage, reasoningSeedProviderSupported, reasoningSeedSupport, shouldSeedRequest } from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { buildVercelTokenPassChatRequest } from '../../../src/host/providers/vercel-token-pass/mapper.ts'
import { VERCEL_TOKEN_PASS_FEATURED_MODEL_IDS, VERCEL_TOKEN_PASS_PROVIDER_ID } from '../../../src/shared/vercel-token-pass-contracts.ts'

describe('Vercel Token Pass route-scoped model identity', () => {
  it('registers facts for every featured wire id without leaking into other providers', () => {
    for (const id of VERCEL_TOKEN_PASS_FEATURED_MODEL_IDS) {
      expect(resolveModelFacts(VERCEL_TOKEN_PASS_PROVIDER_ID, id)?.wireId).toBe(id)
      expect(resolveModelFacts('kimi-code', id)).toBeUndefined()
    }
    expect(resolveModelFacts(VERCEL_TOKEN_PASS_PROVIDER_ID, 'kimi-k3')).toBeUndefined()
    expect(resolveModelFacts(VERCEL_TOKEN_PASS_PROVIDER_ID, 'deepseek/deepseek-v4.1-flash-1215')).toBeUndefined()
  })

  it('resolves exact tiers and rejects unknown point versions and suffixes', () => {
    const expected = {
      'moonshotai/kimi-k3': 'standard',
      'moonshotai/kimi-k3.1-pro': 'standard',
      'zai/glm-5.3': 'standard',
      'zai/glm-5.3-flash': 'lightweight',
      'deepseek/deepseek-v4.1-flash': 'standard',
      'deepseek/deepseek-v4.1-flash-1017': 'standard',
      'deepseek/deepseek-v4.1-flash-1214': 'standard',
      'amazon/ergo-1.0': 'standard',
    } as const
    for (const [id, tier] of Object.entries(expected)) {
      expect(resolveModelCapabilityTier(id, VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe(tier)
    }
    for (const id of ['moonshotai/kimi-k3.2', 'zai/glm-5.3-flash:free', 'deepseek/deepseek-v4.1-flash-1215', 'amazon/ergo-1.1']) {
      expect(resolveModelCapabilityTier(id, VERCEL_TOKEN_PASS_PROVIDER_ID)).toBeUndefined()
    }
  })

  it('uses existing exact runtime families while isolating DeepSeek to its dedicated module', () => {
    expect(matchOpenModelFamily('moonshotai/kimi-k3', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe('kimi-k3')
    expect(matchOpenModelFamily('moonshotai/kimi-k3.1-pro', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe('kimi-k31')
    expect(matchOpenModelFamily('zai/glm-5.3', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe('glm-52')
    expect(matchOpenModelFamily('zai/glm-5.3-flash', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe('glm-53-flash')
    expect(matchOpenModelFamily('amazon/ergo-1.0', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBeUndefined()
    expect(matchOpenModelFamily('moonshotai/kimi-k3.2', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBeUndefined()
    expect(isDeepSeekV41Flash('deepseek/deepseek-v4.1-flash-1214', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe(true)
    expect(matchOpenModelFamily('deepseek/deepseek-v4.1-flash-1214', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBeUndefined()
    expect(resolveDeepSeekFlashGeneration({ provider: VERCEL_TOKEN_PASS_PROVIDER_ID, model: 'deepseek/deepseek-v4.1-flash' })).toBe('1214')
    expect(resolveDeepSeekFlashGeneration({ provider: VERCEL_TOKEN_PASS_PROVIDER_ID, model: 'deepseek/deepseek-v4.1-flash-1017' })).toBe('1017')
    expect(isDeepSeekV41Flash('deepseek/deepseek-v4.1-flash-1215', VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe(false)
  })

  it('enables reasoning seed carriage only for the positively evidenced dated route', () => {
    expect(reasoningSeedProviderSupported(VERCEL_TOKEN_PASS_PROVIDER_ID)).toBe(true)
    expect(reasoningSeedCarriage(VERCEL_TOKEN_PASS_PROVIDER_ID, 'deepseek/deepseek-v4.1-flash-1214')).toBe('marker')
    expect(reasoningSeedSupport(VERCEL_TOKEN_PASS_PROVIDER_ID, 'deepseek/deepseek-v4.1-flash-1214')).toEqual({ family: 'deepseek-v41-flash' })
    for (const id of ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1017', 'moonshotai/kimi-k3', 'amazon/ergo-1.0']) {
      expect(reasoningSeedCarriage(VERCEL_TOKEN_PASS_PROVIDER_ID, id)).toBeUndefined()
      expect(reasoningSeedSupport(VERCEL_TOKEN_PASS_PROVIDER_ID, id)).toBeUndefined()
    }
  })

  it('carries non-empty-tool seed examples through the global gate into final reasoning_content', () => {
    const provider = VERCEL_TOKEN_PASS_PROVIDER_ID
    const model = 'deepseek/deepseek-v4.1-flash-1214'
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'Solve the task.' }] }]
    const tools = [{ name: 'noop', description: 'No-op', parameters: { type: 'object', properties: {} } }]
    const request = { provider, model, messages, tools }
    expect(shouldSeedRequest(request as never, undefined, { targets: [{ provider, model }] })).toBe(true)
    expect(shouldSeedRequest({ ...request, tools: [] } as never, undefined, { targets: [{ provider, model }] })).toBe(false)
    const bare = 'deepseek/deepseek-v4.1-flash'
    expect(shouldSeedRequest({ ...request, model: bare } as never, undefined, { targets: [{ provider, model: bare }] })).toBe(false)
    const seeded = insertReasoningSeed(messages as never, provider, model)
    const built = buildVercelTokenPassChatRequest({ ...request, messages: seeded } as never)
    const wire = built.body.messages as Array<Record<string, unknown>>
    const replayed = wire.filter(message => typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0)
    expect(seeded.length).toBeGreaterThan(messages.length)
    expect(replayed.length).toBeGreaterThan(0)
  })
})
