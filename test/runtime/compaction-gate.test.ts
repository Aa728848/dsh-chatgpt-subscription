import { describe, expect, it } from 'vitest'
import {
  COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT,
  belowThreshold,
  defaultMaxSoftTokens,
  defaultMinSafeOutputTokens,
  evaluateCompactionWatermarks,
  resolveCompactThreshold,
  resolveDshCompactionCeiling,
  resolveRollingCompaction,
  taskCompleteSkipReason,
  armedTaskDecision,
} from '../../src/host/runtime/compaction-gate.ts'
import { pressurePolicyOf } from '../../src/host/runtime/compaction/pressure.ts'

const MINUTE = 60_000

it('leaves normal compaction available while the rolling option changes live', () => {
  let enabled = false
  const config = { rollingCompaction: { get: () => enabled } }
  expect(resolveRollingCompaction()).toBe(true)
  expect(resolveRollingCompaction(config)).toBe(false)
  enabled = true
  expect(resolveRollingCompaction(config)).toBe(true)
})

describe('resolveCompactThreshold', () => {
  it('reads a live volatile field and falls back to "no limit"', () => {
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 250_000 })).toBe(250_000)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => 1_000_000 } })).toBe(1_000_000)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => undefined } })).toBe(COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => { throw new Error('gone') } } })).toBe(0)
    // A non-positive or fractional value is "no limit", never a zero gate.
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 0 })).toBe(0)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: -5 })).toBe(0)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 1024.7 })).toBe(1024)
    expect(resolveCompactThreshold(undefined)).toBe(0)
  })
})

describe('taskCompleteSkipReason', () => {
  const facts = {
    enabled: true,
    threshold: 0,
    pendingWork: false,
    contextTokens: 90_000,
    writtenTtlMs: MINUTE * 60,
    keepaliveTtlMs: MINUTE * 60,
  } as const

  it('compacts when the switch is on and nothing holds it back', () => {
    expect(taskCompleteSkipReason(facts)).toBeUndefined()
  })

  it('never fires while delegated work still runs, because the keepalive still applies', () => {
    expect(taskCompleteSkipReason({ ...facts, pendingWork: true })).toBe('keepalive-pending')
  })

  it('stays inert when the line is switched off, and that check comes before the rest', () => {
    expect(taskCompleteSkipReason({ ...facts, enabled: false, pendingWork: true })).toBe('off')
  })

  it('stays inert on a cache tier the wait-time keepalive never runs on', () => {
    expect(taskCompleteSkipReason({ ...facts, writtenTtlMs: MINUTE * 5 })).toBe('other-tier')
    // A line without a keepalive tier (Kimi) has no tier gate at all.
    expect(taskCompleteSkipReason({ ...facts, keepaliveTtlMs: undefined })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, writtenTtlMs: undefined })).toBeUndefined()
  })

  it('skips a context under the threshold, and treats an unmeasured one as big enough', () => {
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000 })).toBe('below-threshold')
    expect(taskCompleteSkipReason({ ...facts, threshold: 90_000 })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000, contextTokens: undefined })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000, contextTokens: 0 })).toBe('below-threshold')
  })
})

describe('belowThreshold', () => {
  it('0 means no limit', () => {
    expect(belowThreshold(0, 0)).toBe(false)
    expect(belowThreshold(0, undefined)).toBe(false)
    expect(belowThreshold(1, 0)).toBe(true)
  })
})

describe('armedTaskDecision', () => {
  it('leaves the one-shot behavior alone when the line switch is off or absent', () => {
    expect(armedTaskDecision(undefined)).toBe('normal')
    expect(armedTaskDecision({ enabled: false, pendingWork: true, eligible: false })).toBe('normal')
  })

  it('holds while tasks run, then compacts only when the context is eligible', () => {
    expect(armedTaskDecision({ enabled: true, pendingWork: true, eligible: true })).toBe('hold')
    expect(armedTaskDecision({ enabled: true, pendingWork: true, eligible: false })).toBe('hold')
    expect(armedTaskDecision({ enabled: true, pendingWork: false, eligible: true })).toBe('compact')
    expect(armedTaskDecision({ enabled: true, pendingWork: false, eligible: false })).toBe('skip')
  })
})

describe('watermark anti-cap clamping, maxSoftTokens, and outputCapRisk', () => {
  it('computes defaultMaxSoftTokens only for >= 512K windows by capability tier', () => {
    expect(defaultMaxSoftTokens(undefined, 'frontier')).toBeUndefined()
    expect(defaultMaxSoftTokens(272_000, 'frontier')).toBeUndefined()
    expect(defaultMaxSoftTokens(511_999, 'standard')).toBeUndefined()
    expect(defaultMaxSoftTokens(512_000.5, 'standard')).toBeUndefined()
    expect(defaultMaxSoftTokens(512_000, 'frontier')).toBe(320_000)
    expect(defaultMaxSoftTokens(1_000_000, 'standard')).toBe(240_000)
    expect(defaultMaxSoftTokens(1_000_000)).toBe(240_000)
    expect(defaultMaxSoftTokens(1_000_000, 'lightweight')).toBe(160_000)
  })

  it('computes defaultMinSafeOutputTokens capped at 24,576 for >= 64K windows', () => {
    expect(defaultMinSafeOutputTokens(undefined, 200_000)).toBeUndefined()
    expect(defaultMinSafeOutputTokens(0, 200_000)).toBeUndefined()
    expect(defaultMinSafeOutputTokens(-100, 200_000)).toBeUndefined()
    expect(defaultMinSafeOutputTokens(16_384, 65_535)).toBeUndefined()
    expect(defaultMinSafeOutputTokens(16_384, 65_536)).toBe(16_384)
    expect(defaultMinSafeOutputTokens(128_000, 200_000)).toBe(24_576)
  })

  it('clamps hardThresholdTokens with minSafeOutputTokens only when strictly between soft and raw hard', () => {
    // 200K window, deductsOutputReservation: false -> ceiling=167,232, soft=100,339, rawHard=158,870
    const clamped = evaluateCompactionWatermarks({
      contextTokens: 140_000,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
      minSafeOutputTokens: 60_000,
    })
    expect(clamped.hardThresholdTokens).toBe(140_000)
    expect(clamped.status).toBe('hard-limit')
    expect(clamped.shouldCompactImmediately).toBe(true)
    expect(clamped.outputCapRisk).toBe(true)

    const justBelow = evaluateCompactionWatermarks({
      contextTokens: 139_999,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
      minSafeOutputTokens: 60_000,
    })
    expect(justBelow.status).toBe('soft-milestone')
    expect(justBelow.outputCapRisk).toBe(true)

    // When window - minSafeOutputTokens <= softThresholdTokens, keep raw hard threshold.
    const tooTight = evaluateCompactionWatermarks({
      contextTokens: 140_000,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
      minSafeOutputTokens: 110_000,
    })
    expect(tooTight.hardThresholdTokens).toBe(158_870)
    expect(tooTight.status).toBe('soft-milestone')

    // Invalid minSafeOutputTokens values are ignored.
    const invalid = evaluateCompactionWatermarks({
      contextTokens: 140_000,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
      minSafeOutputTokens: -1,
    })
    expect(invalid.hardThresholdTokens).toBe(158_870)
  })

  it('clamps softThresholdTokens with maxSoftTokens while preserving monotonicity and hard > soft', () => {
    const base = {
      contextWindow: 1_000_000,
      reservedOutputTokens: 128_000,
      deductsOutputReservation: false,
      capabilityTier: 'frontier' as const,
      maxSoftTokens: defaultMaxSoftTokens(1_000_000, 'frontier'),
    }
    const below = evaluateCompactionWatermarks({ ...base, contextTokens: 319_999 })
    expect(below.softThresholdTokens).toBe(320_000)
    expect(below.hardThresholdTokens).toBe(855_000)
    expect(below.status).toBe('normal')

    const atSoft = evaluateCompactionWatermarks({ ...base, contextTokens: 320_000 })
    expect(atSoft.status).toBe('soft-milestone')
    expect(atSoft.shouldCompactAtMilestone).toBe(true)

    // maxSoftTokens >= rawHardThresholdTokens does not clamp.
    const overHard = evaluateCompactionWatermarks({ ...base, maxSoftTokens: 900_000, contextTokens: 400_000 })
    expect(overHard.softThresholdTokens).toBe(585_000)
    expect(overHard.status).toBe('normal')

    // softRatio = 0 stays disabled even when maxSoftTokens is set.
    const disabled = evaluateCompactionWatermarks({ ...base, softRatio: 0, contextTokens: 400_000 })
    expect(disabled.softThresholdTokens).toBeUndefined()
    expect(disabled.status).toBe('normal')

    // Combined maxSoftTokens + minSafeOutputTokens keeps status monotonic and hard > soft.
    const rank = (s: string) => s === 'normal' ? 0 : s === 'soft-milestone' ? 1 : s === 'soft-cache-expiring' ? 2 : 3
    let prevRank = 0
    for (let tokens = 0; tokens <= 1_000_000; tokens += 50_000) {
      const ev = evaluateCompactionWatermarks({
        ...base,
        minSafeOutputTokens: 600_000,
        contextTokens: tokens,
      })
      expect(ev.softThresholdTokens).toBe(320_000)
      expect(ev.hardThresholdTokens).toBe(400_000)
      expect(ev.hardThresholdTokens!).toBeGreaterThan(ev.softThresholdTokens!)
      const currentRank = rank(ev.status)
      expect(currentRank).toBeGreaterThanOrEqual(prevRank)
      prevRank = currentRank
    }
  })

  it('reports outputCapRisk strictly against contextWindow - reservedOutputTokens', () => {
    expect(evaluateCompactionWatermarks({
      contextTokens: 136_000,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
    }).outputCapRisk).toBe(false)
    expect(evaluateCompactionWatermarks({
      contextTokens: 136_001,
      contextWindow: 200_000,
      reservedOutputTokens: 64_000,
      deductsOutputReservation: false,
    }).outputCapRisk).toBe(true)
    expect(evaluateCompactionWatermarks({
      contextTokens: 180_000,
      contextWindow: 200_000,
      reservedOutputTokens: 0,
      deductsOutputReservation: false,
    }).outputCapRisk).toBe(false)
    expect(evaluateCompactionWatermarks({ contextWindow: 200_000 }).outputCapRisk).toBe(false)
  })
})

describe('pressurePolicyOf generation selection', () => {
  it('defaults to the current DSH ceiling and keeps legacy output reservation explicit', () => {
    expect(resolveDshCompactionCeiling({ contextWindow: 500_000, reservedOutputTokens: 65_536 })).toBe(450_000)

    const current = pressurePolicyOf({
      thresholdRatio: 0.9,
      headroomTokens: 32_768,
      retainTail: false,
      retainRatio: 0.16,
      maxTokens: 65_536,
      minSummaryTokens: 16_384,
      modelPolicies: [],
    }, { provider: 'deepseek', model: 'v4' })
    expect(current).toMatchObject({ deductsOutputReservation: false })
    expect(resolveDshCompactionCeiling({
      contextWindow: 500_000,
      reservedOutputTokens: 65_536,
      ...current,
    })).toBe(450_000)

    const legacy = pressurePolicyOf({
      thresholdRatio: 0.8,
      headroomTokens: 65_536,
      retainTail: false,
      retainRatio: 0.16,
      maxTokens: 65_536,
      modelPolicies: [],
    }, { provider: 'deepseek', model: 'v4' })
    expect(legacy).toMatchObject({ deductsOutputReservation: true })
    expect(resolveDshCompactionCeiling({
      contextWindow: 500_000,
      reservedOutputTokens: 65_536,
      ...legacy,
    })).toBe(368_928)
  })
})

describe('pressurePolicyOf extra v2 fields', () => {
  it('passes valid quoteRatio, quoteTokens, minSummaryTokens, and maxSummaryOmissions with local override priority', () => {
    const config = {
      thresholdRatio: 0.9,
      headroomTokens: 32_768,
      quoteRatio: 0.16,
      quoteTokens: 32_768,
      minSummaryTokens: 16_384,
      maxSummaryOmissions: 3,
      modelPolicies: [
        {
          provider: 'kimi-code',
          model: 'k3',
          quoteRatio: 0.12,
          quoteTokens: 0,
          minSummaryTokens: 8192,
          maxSummaryOmissions: 0,
        },
        {
          provider: 'bad-line',
          model: 'bad-model',
          quoteRatio: 1.5,
          quoteTokens: -1,
          minSummaryTokens: 0,
          maxSummaryOmissions: 1.2,
        },
      ],
    }
    expect(pressurePolicyOf(config, { provider: 'other', model: 'm' })).toMatchObject({
      quoteRatio: 0.16,
      quoteTokens: 32_768,
      minSummaryTokens: 16_384,
      maxSummaryOmissions: 3,
      deductsOutputReservation: false,
    })
    expect(pressurePolicyOf(config, { provider: 'kimi-code', model: 'k3' })).toMatchObject({
      quoteRatio: 0.12,
      quoteTokens: 0,
      minSummaryTokens: 8192,
      maxSummaryOmissions: 0,
    })
    const invalid = pressurePolicyOf(config, { provider: 'bad-line', model: 'bad-model' })
    expect(invalid.quoteRatio).toBeUndefined()
    expect(invalid.quoteTokens).toBeUndefined()
    expect(invalid.minSummaryTokens).toBeUndefined()
    expect(invalid.maxSummaryOmissions).toBeUndefined()
  })
})
