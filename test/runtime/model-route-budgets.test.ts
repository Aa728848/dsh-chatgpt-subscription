import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { resolveModelCapabilityTier } from '../../src/host/common/model-capability-tier.ts'
import { resolveEffectiveCacheTtl } from '../../src/host/common/cache-liveness.ts'
import { matchOpenModelFamily } from '../../src/host/runtime/open-models/identity.ts'
import { anchorPressureWindow } from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'
import { planIdleExpiryCompaction } from '../../src/host/runtime/compaction-gate.ts'
import { modelLimitsOf, readPressurePolicy } from '../../src/host/runtime/compaction/pressure.ts'
import { RuntimeMeterCollector } from '../../src/host/runtime/meter/collector.ts'
import { formatRuntimeMeterLine } from '../../src/host/runtime/meter/formatter.ts'
import { analyzeSessionContextBreakdown } from '../../src/host/runtime/meter/context-breakdown.ts'

describe('exact runtime identities', () => {
  it.each([
    ['gpt-oss:20b', 'lightweight', 'gpt-oss'],
    ['gpt-oss:120b', 'standard', 'gpt-oss'],
    ['qwen3:32b', 'lightweight', 'qwen-dense'],
    ['qwen2.5:32b-instruct', 'lightweight', 'qwen-dense'],
    ['qwq:32b', 'lightweight', 'qwen-dense'],
    ['gemma4:31b', 'lightweight', 'gemma-4'],
    ['gemma4:26b', 'lightweight', 'gemma-4'],
    ['deepseek-r1:70b', 'standard', 'deepseek-r1'],
  ])('keeps Ollama tag %s local', (model, tier, family) => {
    expect(resolveModelCapabilityTier(model, 'ollama')).toBe(tier)
    expect(matchOpenModelFamily(model, 'ollama')).toBe(family)
    expect(resolveModelCapabilityTier(model, 'copilot')).toBeUndefined()
    expect(matchOpenModelFamily(model, 'copilot')).toBeUndefined()
  })

  it('does not infer unsized, unknown or dynamic variants from their base', () => {
    for (const model of ['gpt-oss:latest', 'gpt-oss:70b', 'qwen3:32b-fake', 'gemma4:q9-fake']) {
      expect(resolveModelCapabilityTier(model, 'ollama')).toBeUndefined()
      expect(matchOpenModelFamily(model, 'ollama')).toBeUndefined()
    }
  })

  it('uses known Gemini and Claude spellings and only RelayOne price marks', () => {
    expect(resolveModelCapabilityTier('claude-fable-5.1', 'opendesign')).toBe('frontier')
    expect(resolveModelCapabilityTier('claude-fable-5.1', 'copilot')).toBeUndefined()
    for (const name of ['3.8-flash', '3.7-flash', '3.6-flash', '3.5-flash', '3.5-flash-lite', '3.1-flash-lite']) {
      const route = { provider: 'command-code', model: `google/gemini-${name}` }
      expect(resolveModelCapabilityTier(route.model, route.provider)).toBe('lightweight')
      expect(resolveEffectiveCacheTtl(route).ttlMs).toBe(3_600_000)
      expect(resolveModelCapabilityTier(route.model + '-preview', route.provider)).toBeUndefined()
    }
    for (const model of ['gemini-4-neon-按次', 'google/gemini-4-neon (1.5x)', 'gemini-4-argon-按次 (2x)']) {
      expect(resolveModelCapabilityTier(model, 'relayone')).toBe('frontier')
      expect(resolveEffectiveCacheTtl({ provider: 'relayone', model }).ttlMs).toBe(3_600_000)
      expect(resolveModelCapabilityTier(model, 'copilot')).toBeUndefined()
    }
    expect(resolveModelCapabilityTier('gemini-4-neon (test)', 'relayone')).toBeUndefined()
    expect(matchOpenModelFamily('qwen-3.8-flash (2x)', 'relayone')).toBe('qwen-open')
  })
})

describe('per-route pressure budgets', () => {
  const provider = 'copilot'
  const model = 'gpt-6.1-sol'
  const route = { provider, model }
  const config = {
    thresholdRatio: 0.75, headroomTokens: 25_000, retainRatio: 0.16,
    modelPolicies: [
      { provider, model: model + '-alt', thresholdRatio: 0.35 },
      { ...route, thresholdRatio: 0.5, retainTokens: 10_000 },
    ],
  }
  it('uses exact policies for the meter, inspector, anchors and idle threshold', () => {
    const session = { id: 'policy', requestHeader: () => ({ config: { ...route, maxTokens: 80_000 } }) }
    const agent = {
      session, ctx: { get: () => ({ engine: { config } }) },
      model: { current: () => ({ ...route, context: { contextWindow: 200_000 }, defaultMaxTokens: 10_000 }) },
    }
    const collector = new RuntimeMeterCollector({ estimateContextTokens: () => 47_500 })
    const sample = collector.sampleForPreStep(agent)!.snapshot
    expect(sample).toMatchObject({ contextWindow: 200_000, reservedOutputTokens: 80_000, compactionCeiling: 95_000, contextPercent: 50 })
    expect(formatRuntimeMeterLine(sample)).toContain('ctx=47.5k/95k cap (50%')
    expect(anchorPressureWindow(agent, route, 200_000)).toBe(95_000)
    const policy = readPressurePolicy(agent, route)
    expect(policy).toEqual({ thresholdRatio: 0.5, headroomTokens: 25_000, retainTokens: 10_000, deductsOutputReservation: true })
    const idle = { ...policy, cacheAlive: true, cacheTtlMs: 300_000, cacheRemainingMs: 30_000, enabled: true,
      pendingWork: false, contextWindow: 200_000, reservedOutputTokens: 80_000 }
    expect(planIdleExpiryCompaction({ ...idle, contextTokens: 56_999 }).kind).toBe('none')
    expect(planIdleExpiryCompaction({ ...idle, contextTokens: 57_000 }).kind).toBe('compact-now')
    collector.onCompactionEnd(session.id)
    expect(analyzeSessionContextBreakdown(session, { meterCollector: () => collector })?.summary.compactionCeiling).toBe(95_000)
  })

  it('rejects stale same-gateway and cross-provider snapshots, including their pressure settings', () => {
    const collector = new RuntimeMeterCollector({ resolveContextWindow: () => 200_000, resolveReservedOutputTokens: () => 44_000 })
    const id = 'switched'
    collector.sampleForPreStep({ session: { id }, model: { current: () => route }, ctx: { get: () => ({ config }) } })
    for (const next of [{ provider, model: 'other' }, { provider: 'other', model }]) {
      const detail = analyzeSessionContextBreakdown({ id, requestHeader: () => ({ config: next }) }, {
        meterCollector: () => collector, resolveModelLimits: () => ({ contextWindow: 1_000_000, reservedOutputTokens: 100_000 }),
      })
      expect(detail?.summary).toMatchObject({ ...next, contextWindow: 1_000_000, reservedOutputTokens: 100_000, compactionCeiling: 900_000 })
    }
  })

  it('reads older model info, keeps output caps separate and tolerates unavailable engines', () => {
    expect(modelLimitsOf({ contextWindow: 262_144, maxOutputTokens: 128_000 })).toEqual({ contextWindow: 262_144 })
    expect(modelLimitsOf({ context: { contextWindow: 320_000 }, contextWindow: 10, defaultMaxTokens: 16_384 }))
      .toEqual({ contextWindow: 320_000, reservedOutputTokens: 16_384 })
    expect(modelLimitsOf({ contextWindow: Infinity, defaultMaxTokens: -5 })).toEqual({})
    expect(readPressurePolicy({ ctx: { get: () => { throw new Error() } } }, route)).toBeUndefined()
    expect(readPressurePolicy({ ctx: { get: () => ({ config }) } }, { provider, model: model + '-preview' }))
      .toEqual({ thresholdRatio: 0.75, headroomTokens: 25_000, retainRatio: 0.16, deductsOutputReservation: true })
  })

  it('penetrates isolated Cordis compaction groups within the same preset without leaking across presets', async () => {
    const root = new Context()
    let ptcAgentCtx: Context | undefined
    let stdAgentCtx: Context | undefined
    let bareAgentCtx: Context | undefined

    root.plugin(function presetPtc(ctx) {
      ctx.plugin(function ptcAgent(c) { ptcAgentCtx = c })
      ctx.isolate('compaction').plugin(function ptcCompaction(c) {
        c.provide('compaction' as never, {
          engine: {
            config: {
              thresholdRatio: 0.9,
              modelPolicies: [
                { provider: 'antigravity-acp', model: 'gemini-4-neon', thresholdRatio: 0.75 },
                { provider: 'sub2api', model: 'group/deepseek-v4.1-flash', thresholdRatio: 0.4291534423828125 },
              ],
            },
          },
        } as never)
      })
    })
    root.plugin(function presetStd(ctx) {
      ctx.plugin(function stdAgent(c) { stdAgentCtx = c })
      ctx.isolate('compaction').plugin(function stdCompaction(c) {
        c.provide('compaction' as never, {
          engine: { config: { thresholdRatio: 0.9, modelPolicies: [] } },
        } as never)
      })
    })
    root.plugin(function presetBare(ctx) {
      ctx.plugin(function bareAgent(c) { bareAgentCtx = c })
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    try {
      expect(ptcAgentCtx!.get('compaction' as never)).toBeUndefined()
      expect(readPressurePolicy({ ctx: ptcAgentCtx }, { provider: 'antigravity-acp', model: 'gemini-4-neon' })?.thresholdRatio)
        .toBe(0.75)
      expect(readPressurePolicy({ ctx: ptcAgentCtx }, { provider: 'sub2api', model: 'group/deepseek-v4.1-flash' })?.thresholdRatio)
        .toBe(0.4291534423828125)
      expect(readPressurePolicy({ ctx: stdAgentCtx }, { provider: 'antigravity-acp', model: 'gemini-4-neon' })?.thresholdRatio)
        .toBe(0.9)
      expect(readPressurePolicy({ ctx: bareAgentCtx }, { provider: 'antigravity-acp', model: 'gemini-4-neon' }))
        .toBeUndefined()
    } finally {
      await root.fiber.dispose()
    }
  })

  it('ignores isolated compaction services until their providing fiber is active', async () => {
    const root = new Context()
    let agentCtx: Context | undefined
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    root.plugin(function preset(ctx) {
      ctx.plugin(function agent(c) { agentCtx = c })
      ctx.isolate('compaction').plugin(async function loadingCompaction(c) {
        c.provide('compaction' as never, {
          engine: { config: { thresholdRatio: 0.42, modelPolicies: [] } },
        } as never)
        await hold
      })
    })
    await new Promise(resolve => setTimeout(resolve, 30))

    try {
      expect(readPressurePolicy({ ctx: agentCtx }, route)).toBeUndefined()
      release()
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(readPressurePolicy({ ctx: agentCtx }, route)?.thresholdRatio).toBe(0.42)
    } finally {
      release()
      await root.fiber.dispose()
    }
  })
})
